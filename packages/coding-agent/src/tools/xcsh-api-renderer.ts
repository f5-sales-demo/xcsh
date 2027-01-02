/** Terminal presentation for live and journaled XC API calls. */
import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import { isContextId } from "@f5-sales-demo/pi-utils";
import type { RenderResultOptions } from "../extensibility/custom-tools/types";
import type { Theme } from "../modes/theme/theme";
import { WHOAMI_PATH, xcshPathname, xcshQueryKind } from "../services/xcsh-api-paths";
import type { AuditActivity } from "../services/xcsh-audit-activity";
import { auditContinuationLines } from "../services/xcsh-audit-cursors";
import { formatXcshRequestScope, xcshPathIsTenantWide, xcshPathNamespace } from "../services/xcsh-request-scope";
import {
	countLabel,
	projectSecurityEvents,
	projectSecurityMetrics,
	SECURITY_EVENT_COLUMNS,
	SECURITY_METRIC_AUDIT_COVERAGE,
	SECURITY_METRIC_COLUMNS,
	SECURITY_PREVIEW_LIMIT,
	securityEventCoverage,
	securityRequestEvidence,
	securityTelemetryRoute,
} from "../services/xcsh-security-telemetry";
import type { OutputMeta } from "./output-meta";
import { humanizeResourceType } from "./render-utils";
import type { XcshApiToolDetails } from "./xcsh-api";
import { certificateEvidenceLines, certificateStatusLabel } from "./xcsh-api-certificate";
import {
	apiFields,
	apiRequestEvidence,
	displayApiText,
	fullApiEvidence,
	hasContinuation,
	parseApiJson,
	safeApiText,
	sensitiveField,
	xcshQueryCollectionCoverage,
} from "./xcsh-api-presentation";

type Args = {
	securityEventContinuation?: string;
	method?: string;
	path?: string;
	paths?: string[];
	payload?: unknown;
	replacementId?: string;
	onImmutableSelectionChange?: string;
	traffic?: { loadBalancer?: string };
	trace?: { requestId?: string };
	watch?: { namespace?: string; loadBalancer?: string };
	audit?: { kind?: string; name?: string };
	auditActivity?: { tenantWide?: true };
};
type Result = {
	content: Array<{ type: string; text?: string }>;
	details?: XcshApiToolDetails & { meta?: OutputMeta };
	isError?: boolean;
};
type Section = { label?: string; lines?: string[]; columns?: string[]; rows?: string[][] };
type Card = {
	purpose: string;
	compactPurpose: string;
	warnings?: string[];
	outcome: string;
	compactOutcome?: string;
	tone: "muted" | "success" | "warning" | "error";
	preview?: Section[];
	sections: () => Section[];
};
type Options = Pick<RenderResultOptions, "expanded" | "isPartial"> & { shortcut?: string; selected?: boolean };

function decodeBlock(text: string): { value?: unknown; raw: string; guidance?: string } {
	const raw = text.replace(/^\d{3}(?:[ \t][^\n]*)?\n\n/, "").trim();
	const value = parseApiJson(raw);
	if (value !== undefined) return { value, raw };
	const split = raw.indexOf("\n\n");
	if (split >= 0) {
		const leading = parseApiJson(raw.slice(0, split));
		if (leading !== undefined) return { value: leading, raw, guidance: raw.slice(split + 2).trim() };
	}
	return { raw };
}

function routePath(value: string | undefined): string {
	if (!value) return "";
	const route = value.startsWith("/") ? value : URL.parse(value)?.pathname;
	return xcshPathname(route ?? "");
}

function words(value: string): string {
	return displayApiText(value.replaceAll("_", " "), Infinity);
}

const queryNames = {
	access: "Access logs",
	audit: "Audit logs",
	events: "Security events",
	incidents: "Security incidents",
	suspicious: "Suspicious-user logs",
	alerts: "Alert history",
	aggregation: "Log aggregation",
	metrics: "Security metrics",
	dns: "DNS load balancer health",
	graph: "Read service graph",
	"billing-summary": "Read billing summary",
	"billing-details": "Read billing usage",
	"app-inventory": "Read application inventory",
};

function securityCard(args: Args, result: Result | undefined, pending: boolean): Card | undefined {
	const d = result?.details;
	if (args.trace || d?.trace) return;
	const path = routePath(d?.resolvedPath) || routePath(d?.url) || routePath(args.path);
	const route = securityTelemetryRoute(path);
	if (!route && !args.securityEventContinuation && !d?.securityEvents && !d?.securityMetrics) return;
	const metrics = route?.route === "metrics" || !!d?.securityMetrics;
	const purpose = metrics ? "Security metrics" : "Security events";
	const waiting = !result || pending;
	const failed = result?.isError || (d?.status ?? 0) >= 400;
	const legacyText = !failed && !d?.securityEvents && !d?.securityMetrics ? result?.content[0]?.text : undefined;
	const value = legacyText ? decodeBlock(legacyText).value : undefined;
	const page = !metrics && !failed ? (d?.securityEvents ?? projectSecurityEvents(value)) : undefined;
	const series = metrics && !failed ? (d?.securityMetrics ?? projectSecurityMetrics(value)) : undefined;
	const outcome = waiting
		? "Pending"
		: failed
			? d?.securityQueryError && d.status === 0
				? "Invalid query"
				: "Unavailable"
			: series
				? `${countLabel(series.series)} series · Step ${series.step ?? "unavailable"}`
				: page?.returned !== undefined
					? securityEventCoverage(page)
					: "Coverage unavailable";
	return {
		purpose,
		compactPurpose: metrics ? purpose : "Events",
		outcome,
		compactOutcome:
			page?.returned === undefined
				? undefined
				: [
						page.matching === undefined
							? `${countLabel(page.returned)} returned`
							: `${countLabel(page.returned)} of ${countLabel(page.matching)}`,
						...(page.more ? ["More pages"] : []),
					].join(" · "),
		tone: waiting ? "muted" : failed ? "error" : page?.undecodable || series?.undecodable ? "warning" : "success",
		sections: () => {
			const sections: Section[] = [];
			const rows = (page?.rows ?? series?.rows ?? []).slice(0, SECURITY_PREVIEW_LIMIT);
			if (rows.length)
				sections.push({
					columns: metrics ? SECURITY_METRIC_COLUMNS : SECURITY_EVENT_COLUMNS,
					rows,
				});
			const notes: string[] = [];
			if (page?.undecodable) notes.push(`Undecodable rows: ${countLabel(page.undecodable)}`);
			if (page?.returned === 0) notes.push("No events were returned.");
			if (series?.undecodable) notes.push(`Undecodable entries: ${countLabel(series.undecodable)}`);
			if (series && series.points > rows.length)
				notes.push(`Showing ${rows.length} of ${countLabel(series.points)} points.`);
			if (d?.securityQueryError) notes.push(d.securityQueryError);
			if (failed && !d?.status && args.securityEventContinuation && !d?.securityQueryError)
				notes.push("Security event continuation is unavailable. Start a fresh query.");
			if (metrics) notes.push(SECURITY_METRIC_AUDIT_COVERAGE);
			if (notes.length) sections.push({ lines: notes });
			const request = d?.securityQueryError
				? []
				: (page?.request ??
					series?.request ??
					securityRequestEvidence(path, args.payload ?? parseApiJson(d?.resolvedPayload ?? "")));
			const evidence = [
				...(d?.scope ? [formatXcshRequestScope(d.scope)] : []),
				...(path ? [`${d?.method ?? args.method ?? "POST"} ${path}`] : []),
				...(d?.status ? [`HTTP ${d.status}`] : []),
				...(d?.requestId ? [`Request ID: ${d.requestId}`] : []),
				...request,
			];
			if (evidence.length) sections.push({ label: "Request evidence", lines: evidence });
			return sections;
		},
	};
}

const AUDIT_ACTOR_PREVIEW = 10;

function auditActorTable(actors: AuditActivity["actors"]): Section {
	return {
		columns: ["Recorded actor", "IAM account", "Writes", "Failed", "Changed resources"],
		rows: actors.map(actor => [
			[...new Set([actor.uid, actor.label])].filter(Boolean).join(" · ") || "Unavailable",
			actor.account ?? (actor.match === "ambiguous" ? "Ambiguous" : "—"),
			String(actor.successful),
			String(actor.failed),
			actor.examples
				.map(change => `${change.operation} ${change.kind} ${change.namespace}/${change.name}`)
				.join("; ") || "—",
		]),
	};
}

function auditActivityCard(result: Result | undefined, pending: boolean): Card {
	const report = result?.details?.auditActivity;
	const purpose = "XC configuration activity";
	if (!report)
		return {
			purpose,
			compactPurpose: purpose,
			outcome: pending || !result ? "Pending" : "Unavailable",
			tone: pending || !result ? "muted" : "error",
			preview: result?.content[0]?.text ? [{ lines: [result.content[0].text] }] : undefined,
			sections: () => [],
		};
	const scope = report.namespace === "system" ? "Tenant-wide" : `Namespace ${report.namespace}`;
	const lines = [
		`${scope} · ${report.startTime} to ${report.endTime}`,
		`Scanned ${report.scanned} of ${report.total ?? "unknown"} audit records · ${report.coverage}`,
	];
	if (report.coverage === "unavailable") lines.push("Audit records unavailable.");
	else {
		if (report.successful === 0 && report.failed === 0 && report.unknown === 0)
			lines.push(
				report.coverage === "complete"
					? "No configuration writes recorded."
					: "No writes observed in the scanned records.",
			);
		if (report.failed) lines.push(`Failed write attempts: ${report.failed}.`);
		if (report.unknown) lines.push(`Write attempts with unknown outcome: ${report.unknown}.`);
		if (report.iam === "unavailable") lines.push("IAM Users attribution unavailable.");
		else if (report.iam === "complete") {
			const unmatched = report.actors.filter(actor => actor.match !== "matched").length;
			if (unmatched)
				lines.push(
					`No unique IAM Users match for ${unmatched} recorded actor ${unmatched === 1 ? "entry" : "entries"}.`,
				);
		}
	}
	const preview: Section[] = [{ lines }];
	if (report.actors.length) preview.push(auditActorTable(report.actors.slice(0, AUDIT_ACTOR_PREVIEW)));
	if (report.actors.length > AUDIT_ACTOR_PREVIEW)
		preview.push({ lines: [`${report.actors.length - AUDIT_ACTOR_PREVIEW} more actor entries in details.`] });
	return {
		purpose,
		compactPurpose: "XC activity",
		outcome:
			report.coverage === "unavailable"
				? "Unavailable"
				: `${report.successful} successful ${report.successful === 1 ? "write" : "writes"}`,
		tone: report.coverage === "complete" ? "success" : report.coverage === "partial" ? "warning" : "error",
		preview,
		sections: () => [
			...(report.actors.length > AUDIT_ACTOR_PREVIEW
				? [auditActorTable(report.actors.slice(AUDIT_ACTOR_PREVIEW))]
				: []),
			{
				label: "Request evidence",
				lines: report.receipts.map(
					receipt =>
						`${receipt.method} ${receipt.path} · ${receipt.status ? `HTTP ${receipt.status}` : "Unavailable"}${receipt.requestId ? ` · ${receipt.requestId}` : ""}`,
				),
			},
		],
	};
}

export function formatAuditActivityText(result: Result, width: number): string | undefined {
	if (!result.details?.auditActivity) return;
	const card = auditActivityCard(result, false);
	return [
		`${card.purpose} · ${card.outcome}`,
		...(card.preview ?? []).flatMap(section => sectionLines(section, width)),
	].join("\n");
}

function makeCard(args: Args, result?: Result, pending = false): Card {
	if (args.auditActivity || result?.details?.auditActivity) return auditActivityCard(result, pending);
	const telemetry = securityCard(args, result, pending);
	if (telemetry) return telemetry;
	const d = result?.details;
	if (args.watch || d?.watch || d?.watchJobId) {
		const target = d?.watch ?? args.watch;
		const purpose = `Watch telemetry${target?.namespace && target.loadBalancer ? ` for ${target.namespace}/${target.loadBalancer}` : ""}`;
		const status = d?.watch?.status;
		const outcome = result?.isError
			? "Watch unavailable"
			: d?.watchJobId
				? `Started ${d.watchJobId}`
				: status === "matched"
					? "Match observed"
					: status === "timeout"
						? "Time budget reached"
						: status === "scope_changed"
							? "Scope changed"
							: status === "cancelled"
								? "Cancelled"
								: "Watching";
		return {
			purpose: safeApiText(purpose),
			compactPurpose: safeApiText(purpose),
			outcome,
			tone: result?.isError
				? "error"
				: status === "matched"
					? "success"
					: status === "timeout"
						? "warning"
						: "muted",
			sections: () =>
				result ? [{ lines: result.content.flatMap(block => block.text?.split("\n").map(safeApiText) ?? []) }] : [],
		};
	}
	const method = d?.method ?? args.method ?? "";
	const path = routePath(d?.resolvedPath) || routePath(d?.url) || routePath(args.path);
	const ns = xcshPathNamespace(path);
	const query = xcshQueryKind(method, path);
	const parts = path.split("/").filter(Boolean);
	const resource = /\/namespaces\/[^/]+\/([^/]+)(?:\/([^/]+))?$/.exec(path);
	const payloadName = apiFields(apiFields(args.payload)?.metadata)?.name;
	const name = resource?.[2] ?? (typeof payloadName === "string" ? payloadName : undefined);
	const kind = resource?.[1] ?? parts.at(-1) ?? "";
	const label = kind === "healthchecks" ? "health check" : humanizeResourceType(kind) || "XC resource";
	let compactPurpose: string | undefined;
	const batchSize = d?.batchSize ?? args.paths?.length ?? 0;
	const traffic = d?.traffic;
	const trace = d?.trace;
	const audit = d?.audit;
	const write = ["POST", "PUT", "PATCH", "DELETE"].includes(method) && !query && !traffic && !trace && !audit;
	const replace = !!(
		d?.replacementStage ||
		d?.replacementId ||
		args.replacementId ||
		args.onImmutableSelectionChange === "recreate"
	);
	let purpose: string;
	if (traffic || args.traffic)
		purpose = `Compare traffic ${traffic?.loadBalancer ?? args.traffic?.loadBalancer ?? ""}`;
	else if (trace || args.trace) purpose = `Trace request ${trace?.requestId ?? args.trace?.requestId ?? ""}`;
	else if (audit || args.audit) purpose = `Audit ${audit?.name ?? args.audit?.name ?? ""}`;
	else if (batchSize) purpose = `Inventory ${batchSize} ${batchSize === 1 ? "path" : "paths"}`;
	else if (query) purpose = queryNames[query];
	else if (path === WHOAMI_PATH) purpose = "Identify XC account";
	else if (path === "/api/web/namespaces" && method === "GET") purpose = "List namespaces";
	else if (path.endsWith("/tenant/settings")) purpose = "Read tenant settings";
	else if (path.endsWith("/quota/usage")) purpose = "Read quota usage";
	else if (replace) {
		purpose = `Replace ${label} ${name ?? ""}`;
		if (name) compactPurpose = `Replace ${name}`;
	} else if (write) {
		const verb = method === "POST" ? "Create" : method === "DELETE" ? "Delete" : "Update";
		purpose = [verb, label, name].filter(Boolean).join(" ");
		if (name) compactPurpose = `${verb} ${name}`;
	} else if (path) {
		purpose = name ? `Read ${label} ${name}` : `List ${words(kind)}`;
		if (name) compactPurpose = `Read ${name}`;
	} else purpose = "XC API request";
	purpose = safeApiText(purpose).replace(/\s+/g, " ") || "XC API request";

	const texts = result?.content.flatMap(block => (block.type === "text" && block.text ? [block.text] : [])) ?? [];
	const blocks = texts.map(decodeBlock);
	const first = blocks.find(block => block.value !== undefined) ?? blocks[0];
	const fields = apiFields(first?.value);
	const status = d?.status;
	const create = d?.createOutcome;
	const mutation = d?.mutationOutcome;
	const certificate = d?.certificateProvisioning;
	const repair = d?.certificateRepair;
	if (d?.mutationProposal) {
		const { approval, preview } = d.mutationProposal;
		return {
			purpose: "Review XC change",
			compactPurpose: "XC change review",
			outcome: "Awaiting human approval",
			tone: "warning",
			sections: () => [{ lines: [preview, approval] }],
		};
	}
	if (repair) {
		return {
			purpose: "Apply approved certificate repair",
			compactPurpose: "Certificate repair",
			outcome: `Configuration ${repair.configuration.replaceAll("_", " ")} · XC ${repair.issuance.replaceAll("_", " ")} · TLS ${repair.publicTls}`,
			tone: result?.isError || repair.publicTls !== "verified" ? "warning" : "success",
			sections: () => [
				{
					lines: [
						...(repair.replacementId
							? [`Replacement ${repair.replacementId} · ${repair.replacementStage ?? "unavailable"}`]
							: []),
						...(repair.replacementCode ? [repair.replacementCode.replaceAll("_", " ")] : []),
						...repair.requests.map(
							row =>
								`${row.method} ${routePath(row.path)} · HTTP ${row.status || "unavailable"}` +
								(row.requestId ? ` · request ${row.requestId}` : ""),
						),
					],
				},
			],
		};
	}

	const dnsChange = d?.certificateDnsChange;
	if (dnsChange) {
		const { proposal } = dnsChange;
		return {
			purpose: "Apply approved certificate DNS record",
			compactPurpose: "Certificate DNS",
			outcome: `DNS configuration ${dnsChange.configuration.replaceAll("_", " ")}`,
			tone: result?.isError ? "warning" : "success",
			sections: () => [
				{
					lines: [
						`Zone ${proposal.zone} · group ${proposal.group}`,
						`${proposal.type} ${proposal.owner} → ${proposal.value} · TTL ${proposal.ttl}s`,
						`Public DNS visibility ${dnsChange.visibility.replaceAll("_", " ")}`,
						...dnsChange.requests.map(request => `HTTP ${request.status} · request ${request.requestId}`),
					],
				},
			],
		};
	}
	const skipped = d?.writeAttempted === false;
	const alreadyAbsent = skipped && method === "DELETE" && d?.mutationPreflight?.outcome === "absent";
	const scimBlocked = write && !d && first?.raw.startsWith("SCIM requires a single read-only GET path.");
	const failed = create
		? create.outcome !== "created" && create.outcome !== "duplicate"
		: !!result?.isError || status === 0 || !!scimBlocked || (!skipped && (status ?? 0) >= 400);
	const readback = mutation?.verification ?? d?.mutationReadback;
	const items = Array.isArray(fields?.items) ? fields.items : undefined;
	const creatorIncomplete = fields?.complete === false && typeof fields?.unknownAttribution === "number";
	const queryCoverage = d?.queryCoverage ?? (query ? xcshQueryCollectionCoverage(query, fields ?? {}) : undefined);
	const unknownQueryCounts = queryCoverage?.some(line => line.endsWith("coverage unavailable"));
	const records =
		items ?? ["logs", "events", "incidents", "alerts", "data"].map(key => fields?.[key]).find(Array.isArray);
	const matching =
		typeof fields?.total_hits === "string" || typeof fields?.total_hits === "number" ? fields.total_hits : undefined;
	const pages = !!fields && (hasContinuation(fields) || Boolean(fields.continue || fields.has_more));
	const moreCount = Array.isArray(records) && matching !== undefined && Number(matching) > records.length;
	const batchOutcomes = d?.batchOutcomes ?? [];
	const batchFailed =
		d?.batchSuccessCount === undefined
			? batchOutcomes.filter(entry => entry.status < 200 || entry.status >= 300).length
			: Math.max(0, batchSize - d.batchSuccessCount);
	const batchMorePages = batchOutcomes.some(entry => entry.morePages);
	const countedPaths = batchOutcomes.flatMap(entry => (entry.counts ? [entry.counts] : []));
	const batchConfirmed = countedPaths.length
		? countedPaths.reduce((total, counts) => total + counts.confirmed, 0)
		: d?.batchTotalItems;
	const partial =
		creatorIncomplete ||
		(Array.isArray(fields?.errors) && fields.errors.length > 0) ||
		traffic?.sources.some(source => source.coverage !== "complete") ||
		trace?.sources.some(source => source.coverage !== "complete") ||
		trace?.configuration.some(entry => !entry.verified) ||
		!!trace?.configurationNote ||
		(audit && audit.coverage !== "complete");
	const limited = pages || moreCount || !!d?.auditContinuation;
	const truncated = blocks.some(block => /(?:\[.*\btruncated\b|response truncated|output truncated)/i.test(block.raw));
	const savedPreview = !!(batchSize && d?.meta?.truncation?.artifactId);
	const coverage = partial
		? "Incomplete"
		: limited
			? "Partial page"
			: truncated && !savedPreview
				? "Evidence truncated"
				: undefined;
	const blocked =
		scimBlocked ||
		(write &&
			failed &&
			(fields?.code === "preflight_failed" ||
				((!status || status < 400) &&
					/(?:no (?:write|mutation|put|delete|post|patch) (?:was )?sent|read.only|preflight)/i.test(
						first?.raw ?? "",
					))));
	const declaredCount =
		batchConfirmed ?? records?.length ?? d?.itemCount ?? (matching === 0 || matching === "0" ? 0 : undefined);
	let outcome: string;
	let tone: Card["tone"] = "success";
	if (!result || pending) [outcome, tone] = ["Pending", "muted"];
	else if (replace) {
		outcome =
			d?.replacementStage === "complete" && !failed
				? "Replacement verified"
				: `Replacement ${d?.replacementStage ?? "pending"}`;
		tone = d?.replacementStage === "complete" && !failed ? "success" : "warning";
	} else if (mutation?.outcome === "pending") [outcome, tone] = ["Pending", "warning"];
	else if (mutation?.outcome === "unavailable") [outcome, tone] = ["Verification unavailable", "warning"];
	else if (readback?.outcome === "concurrent") [outcome, tone] = ["Concurrent change", "warning"];
	else if (mutation?.outcome === "unchanged" && method === "PUT") outcome = "Unchanged";
	else if (create?.outcome === "duplicate") [outcome, tone] = ["Already exists", "warning"];
	else if (create?.outcome === "unverified") [outcome, tone] = ["Create unverified", "warning"];
	else if (create?.outcome === "blocked")
		[outcome, tone] = [create.reason === "quota" ? "Quota exhausted" : "Create blocked", "error"];
	else if (create?.outcome === "rejected")
		[outcome, tone] = [create.reason === "quota" ? "Quota exhausted" : "Create rejected", "error"];
	else if (create?.outcome === "created" && create.warnings?.length)
		[outcome, tone] = ["Created · quota warning", "warning"];
	else if (alreadyAbsent) outcome = "Already absent";
	else if (skipped || blocked) [outcome, tone] = ["Write blocked", "error"];
	else if (d?.invalidQueryParameter) [outcome, tone] = ["Invalid query", "error"];
	else if (mutation?.outcome === "verified" && mutation.dispatch.disposition === "ambiguous")
		[outcome, tone] = [method === "DELETE" ? "Absence verified" : "Settings verified", "warning"];
	else if (readback?.outcome === "verified") outcome = method === "DELETE" ? "Absence verified" : "Settings verified";
	else if (readback || (write && !failed && !!status && status < 300)) {
		[outcome, tone] = [readback?.outcome === "mismatch" ? "Readback mismatch" : "Accepted, unverified", "warning"];
	} else if (d?.readOutcome === "not-found") [outcome, tone] = [ns ? `Not found in ${ns}` : "Not found", "muted"];
	else if (d?.readOutcome === "visibility-unknown") [outcome, tone] = ["Visibility unknown", "warning"];
	else if (d?.readOutcome === "unimplemented") [outcome, tone] = ["Operation unavailable", "warning"];
	else if (d?.readOutcome === "access-denied") [outcome, tone] = ["Access denied", "error"];
	else if (failed) {
		outcome =
			status && status >= 400
				? `HTTP ${status}`
				: /timeout|timed out/i.test(first?.raw ?? "")
					? "Timed out"
					: /cancel|abort/i.test(first?.raw ?? "")
						? "Canceled"
						: "Request failed";
		tone = "error";
	} else if (batchFailed)
		[outcome, tone] = [`${batchFailed} ${batchFailed === 1 ? "path" : "paths"} failed`, "warning"];
	else if (batchSize && status === 207) [outcome, tone] = ["Some paths failed", "warning"];
	else if (batchMorePages) [outcome, tone] = ["More pages available", "muted"];
	else if (coverage) [outcome, tone] = [coverage, "warning"];
	else if (d?.cacheHit) outcome = declaredCount === undefined ? "Cache hit" : `${declaredCount} cached`;
	else if (batchSize && declaredCount !== undefined) outcome = `${declaredCount} confirmed`;
	else if (declaredCount !== undefined) outcome = declaredCount === 0 ? "No items" : `${declaredCount} returned`;
	else if (audit) outcome = `${audit.changes.length} changes`;
	else if (trace) outcome = `${trace.sources.reduce((n, source) => n + source.records.length, 0)} matches`;
	else if (batchSize) outcome = "All paths read";
	else if (unknownQueryCounts) [outcome, tone] = ["Counts unavailable", "warning"];
	else if (queryCoverage) {
		const count = queryCoverage.length === 1 ? /returned: (\d+)$/.exec(queryCoverage[0]!)?.[1] : undefined;
		outcome = count ? `${count} returned` : "Completed";
	} else if (query && (!fields || (!records && matching === undefined && !fields.aggs && query !== "dns")))
		[outcome, tone] = ["Evidence unavailable", "warning"];
	else outcome = "Completed";
	if (certificate) {
		if (method === "GET" && !failed) outcome = "Configuration read";
		outcome += ` · ${certificateStatusLabel[certificate.status]}`;
		if (tone === "success" && certificate.status !== "valid") tone = "warning";
	}

	return {
		purpose,
		compactPurpose: compactPurpose ? safeApiText(compactPurpose).replace(/\s+/g, " ") : purpose,
		outcome: safeApiText(outcome),
		tone,
		warnings: create?.outcome === "created" ? create.warnings : undefined,
		sections: () => {
			const sections: Section[] = [];
			const payload = d?.resolvedPayload ? parseApiJson(d.resolvedPayload) : args.payload;
			const add = (label: string | undefined, lines: string[]) => {
				if (lines.length) sections.push({ label, lines });
			};
			const table = (label: string, columns: string[], rows: string[][]) => {
				if (rows.length) sections.push({ label, columns, rows });
			};

			let scope = d?.scope;
			if ((!scope || query) && !batchSize) {
				if (ns) scope = { ...scope, namespaces: [ns], tenantWide: false };
				else if (xcshPathIsTenantWide(path)) scope = { ...scope, namespaces: [], tenantWide: true };
			}
			const context = d?.contextScope ?? (isContextId(d?.contextName) ? undefined : d?.contextName);
			const nsLabel = scope?.namespaces.length === 1 && !scope.tenantWide ? scope.namespaces[0] : undefined;
			const scopeSelector =
				scope?.tenant && nsLabel
					? [scope.tenant, nsLabel].map(value => encodeURIComponent(value.toWellFormed())).join(":")
					: undefined;
			const scopeLine = scope ? formatXcshRequestScope(scope) : undefined;
			add(undefined, [
				...(scopeLine ? [scopeLine] : [d?.batchTenant, d?.batchNamespace].filter((x): x is string => !!x)),
				...(context && context !== scopeSelector ? [`Context ${context}`] : []),
			]);
			if (certificate) add("Automatic certificate", certificateEvidenceLines(certificate));
			if (coverage || batchMorePages)
				add("Coverage", [
					...(creatorIncomplete
						? [`Unknown creator attribution: ${fields?.unknownAttribution}`]
						: partial
							? ["Some requests, records, or matches could not be confirmed."]
							: []),
					...(limited ? ["Counts may cover only the returned page."] : []),
					...(batchMorePages
						? ["Membership counts cover the returned pages. Additional pages are available."]
						: []),
					...(pages ? ["Continuation values are redacted."] : []),
					...(truncated ? ["The journal retained a truncated response."] : []),
				]);
			if (queryCoverage) add("Query coverage", queryCoverage);
			if (d?.auditContinuation) add("Audit continuation", auditContinuationLines(d.auditContinuation));
			if (replace)
				add("Replacement", [
					`Stage: ${d?.replacementStage ?? "Unavailable"}`,
					...(d?.replacementId ? [`Replacement ID: ${d.replacementId}`] : []),
					...(d?.replacementId && d.replacementStage !== "complete" ? ["Resume with this replacement ID."] : []),
					...(d?.replacementId || d?.replacementStage === "complete"
						? ["Cutover can cause downtime and change the VIP."]
						: []),
				]);
			else if (write && result && !pending) {
				const before = mutation?.preflight ?? d?.mutationPreflight;
				add(
					"Before",
					before
						? [
								[before.outcome, before.status ? `HTTP ${before.status}` : "No HTTP response"].join(" · "),
								...(before.reason ? [before.reason] : []),
								...(mutation?.preflight?.requestId ? ["Request ID: " + mutation.preflight.requestId] : []),
							]
						: ["Preflight evidence unavailable."],
				);
				const dispatch = mutation?.dispatch;
				const writeLine =
					dispatch?.disposition === "ambiguous"
						? "Write acknowledgement unavailable."
						: dispatch?.disposition === "accepted"
							? "Accepted for asynchronous processing."
							: dispatch?.disposition === "rejected"
								? "Request rejected."
								: dispatch?.disposition === "acknowledged"
									? "Write accepted."
									: undefined;
				add("Write", [
					create?.outcome === "duplicate"
						? create.message
						: alreadyAbsent
							? "Already absent · no delete sent"
							: mutation?.outcome === "unchanged"
								? mutation.message
								: skipped || blocked
									? "Blocked before sending a mutation."
									: (writeLine ??
										(readback || !failed
											? "Write accepted."
											: status
												? "Request rejected."
												: "Write disposition unavailable.")),
					...(dispatch?.status ? ["HTTP " + dispatch.status] : []),
					...(dispatch?.requestId ? ["Request ID: " + dispatch.requestId] : []),
				]);
				add(
					"After",
					readback
						? [
								`${readback.outcome} · ${readback.status ? `HTTP ${readback.status}` : "No HTTP response"} · ${readback.attempts} readback ${readback.attempts === 1 ? "attempt" : "attempts"}`,
								...(readback.reason ? [readback.reason] : []),
								...(mutation?.verification?.requestIds ?? []).map(id => "Request ID: " + id),
							]
						: [
								mutation?.outcome === "unavailable"
									? mutation.message
									: skipped || blocked
										? "Readback was unnecessary."
										: "Readback evidence unavailable.",
							],
				);
				const requested = apiFields(apiFields(payload)?.spec);
				if (requested && !apiFields(fields?.spec)) {
					add(
						readback?.outcome === "verified" ? "Verified settings" : "Requested settings",
						fullApiEvidence(requested),
					);
				}
			}

			if (savedPreview) add("Output preview", ["Full response saved with this tool result."]);
			if (batchSize)
				add("Inventory", [
					`Completed paths: ${d?.batchSuccessCount ?? "Unavailable"}/${batchSize}`,
					`Confirmed members: ${batchConfirmed ?? "Unavailable"}`,
					...(d?.batchExternalVisibleItems !== undefined
						? [`External-visible: ${d.batchExternalVisibleItems}`]
						: []),
					...(d?.batchUnknownScopeItems !== undefined ? [`Unknown scope: ${d.batchUnknownScopeItems}`] : []),
				]);
			if (d?.batchOutcomes)
				table(
					"Per-path inventory",
					["Route", "HTTP", "Confirmed", "External", "Unknown", "Coverage"],
					d.batchOutcomes.map(entry => [
						routePath(entry.path),
						String(entry.status || "Unavailable"),
						String(entry.counts?.confirmed ?? "Unavailable"),
						String(entry.counts?.external ?? "Unavailable"),
						String(entry.counts?.unknown ?? "Unavailable"),
						entry.morePages
							? "More pages"
							: entry.counts
								? "Returned page"
								: entry.status >= 200 && entry.status < 300
									? "Response returned"
									: "Unavailable",
					]),
				);
			if (traffic) {
				for (const source of traffic.sources) {
					add(source.label, [
						`${source.window.start} to ${source.window.end}`,
						`${source.coverage} · Matching: ${source.matching ?? "Unavailable"}`,
					]);
					table(
						"Buckets",
						["Value", "Count"],
						source.buckets.map(row => [row.key, String(row.count)]),
					);
					add("Source request", [
						`POST ${routePath(source.path)} · HTTP ${source.status || "unavailable"}`,
						...(source.requestId ? [`Request ID: ${source.requestId}`] : []),
					]);
				}
				add("Filter", apiRequestEvidence(undefined, { filter: traffic.filter }));
			}
			if (trace) {
				add("Window", [`${trace.startTime} to ${trace.endTime}`]);
				for (const source of trace.sources) {
					add(source.label, [`${source.coverage} · ${source.records.length} exact records`]);
					table(
						"Matches",
						["Time", "HTTP", "Action", "Event"],
						source.records.map(row => [
							row.time ?? "",
							row.httpStatus === undefined ? "" : String(row.httpStatus),
							row.action ?? "",
							[row.eventType, row.loadBalancer].filter(Boolean).join(" · "),
						]),
					);
					add("Source request", [
						`POST ${routePath(source.path)} · HTTP ${source.httpStatus || "unavailable"}`,
						...(source.readId ? [`Read ID: ${source.readId}`] : []),
					]);
				}
				add("Current configuration", fullApiEvidence(trace.configuration).concat(trace.configurationNote ?? []));
			}
			if (audit) {
				add("Audit scan", [
					...(audit.requestedWindow
						? [
								`Requested ${audit.requestedWindow.startTime} to ${audit.requestedWindow.endTime}`,
								`Queried ${audit.startTime} to ${audit.endTime}`,
							]
						: [`${audit.startTime} to ${audit.endTime}`]),
					`Scanned ${audit.scanned}/${audit.matching ?? "unknown"} · ${audit.coverage}`,
					...(audit.problems?.length
						? [
								`Coverage gaps: ${audit.problems.join(", ")}`,
								`Page matching totals: ${audit.pages.map(page => page.matching ?? "unavailable").join(" / ")}`,
							]
						: []),
				]);
				for (const change of audit.changes) {
					add(
						[change.time ?? "Time unavailable", change.operation, change.actor ?? "Actor unavailable"].join(
							" · ",
						),
						[...(change.status ? [`Recorded status: ${change.status}`] : []), `Field diff: ${change.diff}`],
					);
					table(
						"Changes",
						["Field", "Before", "After"],
						change.fields.map(field => [
							field.field,
							...[field.before, field.after].map(value =>
								field.field.split(/[. /]+/).some(sensitiveField) ? "[Redacted]" : (value ?? "Unavailable"),
							),
						]),
					);
				}
				add(
					"Audit reads",
					audit.pages.map(
						page =>
							`POST ${routePath(page.path)} · HTTP ${page.status || "unavailable"}${page.requestId ? ` · ${page.requestId}` : ""}`,
					),
				);
			}

			const retained = new Set<string>();
			const addResponse = (block: ReturnType<typeof decodeBlock>, label: string) => {
				if (
					retained.has(block.raw) ||
					block.raw === scopeLine ||
					(scopeLine && d?.batchOutcomes && block.raw.startsWith(`${scopeLine}\n`)) ||
					(block === first && !!block.value && (traffic || trace || audit))
				)
					return;
				retained.add(block.raw);
				const object = apiFields(block.value);
				if (object && replace && block === first) {
					const evidence = { ...object };
					if (evidence.stage === d?.replacementStage) delete evidence.stage;
					if (evidence.replacementId === d?.replacementId) delete evidence.replacementId;
					add(label, fullApiEvidence(evidence));
					return;
				}
				if (object && !failed && !traffic && !trace && !audit) {
					const rest = { ...object };
					if (query && matching !== undefined && block === first) {
						add("Result counts", [`Returned: ${declaredCount ?? "Unavailable"} · Matching: ${matching}`]);
						delete rest.total_hits;
					}
					if (creatorIncomplete && block === first) delete rest.unknownAttribution;
					if (path.endsWith("/tenant/settings")) {
						const settings = [
							"sso_enabled",
							"scim_enabled",
							"otp_enabled",
							"otp_status",
							"max_credentials_expiry",
						];
						add(
							"Authentication and expiry",
							settings.flatMap(key => {
								const lines = Object.hasOwn(rest, key)
									? fullApiEvidence({ [key]: rest[key] })
									: [`${key}: Unavailable`];
								delete rest[key];
								return lines;
							}),
						);
					}
					const metadata = apiFields(rest.metadata);
					if (metadata && name) {
						add("Resource identity", fullApiEvidence(metadata));
						delete rest.metadata;
					}
					if (Object.hasOwn(rest, "spec")) {
						add("Configuration", fullApiEvidence(rest.spec));
						delete rest.spec;
					}
					for (const key of ["items", "logs", "events", "incidents", "alerts", "data"] as const) {
						const rows = object[key];
						if (!Array.isArray(rows)) continue;
						delete rest[key];
						const collection =
							key === "items" && path === "/api/web/namespaces"
								? "Visible namespaces"
								: query
									? queryNames[query]
									: words(key);
						if (!rows.length) add(collection, ["No records returned."]);
						table(
							collection,
							["Record", "Fields"],
							rows.map((row, i) => {
								const decoded = typeof row === "string" ? (parseApiJson(row) ?? row) : row;
								return [String(i + 1), fullApiEvidence(decoded).join("\n")];
							}),
						);
					}
					const aggregations = apiFields(object.aggs);
					if (aggregations) {
						delete rest.aggs;
						if (!Object.keys(aggregations).length) add("Aggregation", ["No aggregation buckets returned."]);
						for (const [name, value] of Object.entries(aggregations)) {
							const agg = apiFields(value);
							const fieldAggregation = apiFields(agg?.field_aggregation);
							const bucketContainer = fieldAggregation ?? agg;
							const buckets = bucketContainer?.buckets;
							const rows = Array.isArray(buckets)
								? buckets.map((bucket, i) => [String(i + 1), bucket] as const)
								: Object.entries(apiFields(buckets) ?? {});
							if (buckets !== undefined) {
								if (!rows.length) add(name, ["No buckets returned."]);
								table(
									name,
									["Bucket", "Fields"],
									rows.map(([key, bucket]) => [key, fullApiEvidence(bucket).join("\n")]),
								);
								const remaining = { ...bucketContainer };
								delete remaining.buckets;
								if (Object.keys(remaining).length) add(name, fullApiEvidence(remaining));
								if (fieldAggregation && agg) {
									const siblings = { ...agg };
									delete siblings.field_aggregation;
									if (Object.keys(siblings).length) add(name, fullApiEvidence(siblings));
								}
								continue;
							}
							const otherFields = fullApiEvidence(value);
							if (otherFields.length && (agg === undefined || Object.keys(agg).length)) add(name, otherFields);
						}
					}
					if (Object.keys(rest).length) add(label, fullApiEvidence(rest));
				} else if (block.value !== undefined) {
					add(label, fullApiEvidence(block.value));
				} else {
					add(label, safeApiText(block.raw).split("\n").filter(Boolean));
				}
				const guidance = block.guidance;
				if (guidance?.endsWith("Use this result when summarizing the write.") && readback?.outcome === "verified")
					return;
				if (guidance) add("Guidance", safeApiText(guidance).split("\n"));
			};
			for (const block of blocks)
				addResponse(
					block,
					block !== first
						? "Additional response"
						: d?.readOutcome === "not-found" || d?.readOutcome === "visibility-unknown"
							? "Response"
							: failed && !readback
								? "Error"
								: write
									? "Write response"
									: "Retained response",
				);
			if (!sections.length && result) add(undefined, ["Response evidence unavailable."]);
			if (replace) {
				add("Replacement operation", [
					...(path ? [`${args.method ?? "PUT"} ${path}`] : []),
					...(status ? [`Outcome: HTTP ${status}`] : []),
					...(d?.requestId ? [`Operation ID: ${d.requestId}`] : []),
				]);
				add(
					"Request evidence",
					d?.replacementRequests?.map(
						request =>
							`${request.method} ${routePath(request.path)} · ${request.status ? `HTTP ${request.status}` : "No HTTP response"} · Request ID: ${request.requestId}`,
					) ?? [],
				);
			} else {
				add(d ? "Request evidence" : "Requested operation", [
					...(method && path ? [`${method} ${path}`] : []),
					...(d?.invalidQueryParameter
						? ["Blocked before sending"]
						: status && !skipped
							? [`HTTP ${status}`]
							: d && !skipped
								? ["No HTTP response"]
								: []),
					...(d?.requestId && !skipped ? [`Request ID: ${d.requestId}`] : []),
					...(d?.errorCodeLabel ? [`Error code: ${d.errorCodeLabel}`] : []),
					...(d?.retried ? ["Retries: 1"] : d?.cacheHit ? ["Cache hit"] : []),
					...(d?.durationMs !== undefined ? [`Duration: ${d.durationMs} ms`] : []),
					...apiRequestEvidence(d?.url ?? args.path, payload),
				]);
			}
			return sections;
		},
	};
}

function sectionLines(section: Section, width: number): string[] {
	const lines =
		section.lines?.flatMap(line =>
			safeApiText(line)
				.split("\n")
				.flatMap(row => wrapTextWithAnsi(row, width)),
		) ?? [];
	if (!section.columns || !section.rows) return lines;
	const headings = section.columns;
	const gap = 2;
	const available = width - gap * (headings.length - 1);
	const preferredWidths = headings === SECURITY_EVENT_COLUMNS ? [24, 12, 10, 12, 36, 13] : undefined;
	const preferredTotal = preferredWidths?.reduce((sum, value) => sum + value, 0);
	const columnWidth = Math.floor(available / headings.length);
	const widths =
		preferredWidths && preferredTotal !== undefined && available >= preferredTotal
			? preferredWidths.map((value, i) => (i === headings.length - 1 ? value + available - preferredTotal : value))
			: headings.map(() => columnWidth);
	if (columnWidth < 11 || (preferredWidths && available < 94)) {
		for (const row of section.rows) {
			if (lines.length) lines.push("");
			for (const [index, heading] of headings.entries()) {
				const [first, ...rest] = safeApiText(row[index] ?? "").split("\n");
				lines.push(
					...wrapTextWithAnsi(`${heading}: ${first}`, width),
					...rest.flatMap(line => wrapTextWithAnsi(line, width)),
				);
			}
		}
		return lines;
	}
	const rowLines = (row: string[]) => {
		const columns = row.map((cell, i) =>
			safeApiText(cell)
				.split("\n")
				.flatMap(line => wrapTextWithAnsi(line, widths[i]!)),
		);
		for (let index = 0; index < Math.max(...columns.map(column => column.length)); index++) {
			lines.push(
				columns
					.map((column, i) => {
						const cell = column[index] ?? "";
						return cell + " ".repeat(Math.max(0, widths[i]! - visibleWidth(cell)));
					})
					.join(" ".repeat(gap))
					.trimEnd(),
			);
		}
	};
	rowLines(headings);
	for (const row of section.rows) rowLines(row);
	return lines;
}

function cardOutcome(card: Card, width: number): string {
	const long = ` · ${card.outcome}`;
	return card.compactOutcome && visibleWidth(card.purpose + long) > width ? ` · ${card.compactOutcome}` : long;
}

function component(card: Card, options: Options, theme: Theme): Component {
	let widthCached = 0;
	let linesCached: string[] | undefined;
	return {
		render(width) {
			if (linesCached && widthCached === width) return linesCached;
			const arrow = options.expanded ? "▾" : "▸";
			const hint = options.shortcut ? ` (${options.shortcut})` : "";
			const outcome = cardOutcome(card, width - visibleWidth(arrow) - 1);
			// Keep an uncertain or failed disposition visible when compacting the target.
			const available = width - visibleWidth(arrow) - 1 - visibleWidth(outcome);
			const withHint = available - visibleWidth(hint);
			const compact = visibleWidth(card.purpose) <= withHint ? card.purpose : card.compactPurpose;
			const shownHint = visibleWidth(compact) <= withHint ? hint : "";
			const purpose = !shownHint && visibleWidth(card.purpose) <= available ? card.purpose : compact;
			const header = `${arrow} ${truncateToWidth(purpose, Math.max(1, available - visibleWidth(shownHint)))}${theme.fg(card.tone, outcome)}${theme.fg("dim", shownHint)}`;
			const lines = [truncateToWidth(options.selected ? theme.bold(header) : header, width)];
			for (const warning of card.warnings ?? []) {
				lines.push(
					...wrapTextWithAnsi(theme.fg("warning", safeApiText(warning)), Math.max(1, width - 2)).map(
						line => `  ${line}`,
					),
				);
			}
			for (const section of card.preview ?? []) {
				for (const line of sectionLines(section, Math.max(1, width - 2))) lines.push(`  ${line}`);
			}
			if (options.expanded) {
				const contentWidth = Math.max(1, width - 2);
				for (const section of card.sections()) {
					if (section.label)
						lines.push(
							...wrapTextWithAnsi(theme.fg("toolTitle", safeApiText(section.label)), contentWidth).map(
								line => `  ${line}`,
							),
						);
					for (const line of sectionLines(section, contentWidth)) lines.push(`  ${line}`);
				}
			}
			widthCached = width;
			linesCached = lines;
			return lines;
		},
		invalidate() {
			linesCached = undefined;
		},
	};
}

export const xcshApiToolRenderer = {
	renderCall(args: Args = {}, options: Options, theme: Theme): Component {
		return component(makeCard(args), options, theme);
	},
	renderResult(result: Result, options: Options, theme: Theme, args: Args = {}): Component {
		return component(makeCard(args, result, options.isPartial), options, theme);
	},
};

/** XC API-specific data and layout inside the shared transcript disclosure. */
export function xcshApiTranscriptView(args: Args = {}, result?: Result, pending = false) {
	const card = makeCard(args, result, pending);
	return {
		summary(width: number, theme: Theme): string {
			const outcome = cardOutcome(card, width);
			const available = Math.max(1, width - visibleWidth(outcome));
			const purpose = visibleWidth(card.purpose) <= available ? card.purpose : card.compactPurpose;
			return `${truncateToWidth(purpose, available)}${theme.fg(card.tone, outcome)}`;
		},
		preview(width: number): string[] {
			return (card.preview ?? []).flatMap(section => sectionLines(section, width));
		},
		details(width: number, theme: Theme): string[] {
			return card
				.sections()
				.flatMap(section => [
					...(section.label ? wrapTextWithAnsi(theme.fg("toolTitle", safeApiText(section.label)), width) : []),
					...sectionLines(section, width),
				]);
		},
	};
}
