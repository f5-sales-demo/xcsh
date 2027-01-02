import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type Duplex, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { untilAborted } from "@f5-sales-demo/pi-utils";
import { alertsHistoryAggregationPath, alertsHistoryScope, validAlertsHistoryRead } from "./alerts-history-survey";
import { atiSurveyReads, validAtiSurveyRead } from "./ati-survey";
import { auditLogSurveyScope, auditSurveyReadPaths, validAuditLogRead } from "./audit-survey";
import {
	BILLING_USAGE_DETAILS,
	BILLING_USAGE_DETAILS_READ,
	BILLING_USAGE_SUMMARY_READ,
	billingSummaryDuration,
	billingUsageFeature,
	validBillingDetailsRead,
	validBillingSummaryRead,
} from "./billing-usage-survey";
import { botDefenseSurveyRead, validBotDefenseSurveyRead } from "./bot-defense-survey";
import { botReportHistoryNamespace, botReportHistoryReadPath } from "./bot-report-history";
import {
	cdnPerformanceNamespace,
	cdnPerformanceReadPath,
	cdnRequestsReads,
	cdnRequestsView,
	validCdnPerformanceRead,
	validCdnRequestsRead,
} from "./cdn-performance-survey";
import { csdSurveyReadPath, csdSurveyScope, validCsdSurveyRead } from "./csd-survey";
import { distributedAppsActiveReads } from "./distributed-apps-survey";
import {
	dnsPerformanceOperation,
	dnsPerformanceRoute,
	dnsZoneMetricsLanding,
	validDnsPerformanceRead,
} from "./dns-performance-survey";
import {
	httpLoadBalancerSecurityView,
	httpSecurityReads,
	suspiciousUserLogHasNoSubject,
	validHttpSecurityRead,
} from "./http-load-balancer-security-survey";
import {
	allHttpMonitorsPath,
	httpMonitorHealthReadPath,
	httpMonitorViewNamespace,
	validHttpMonitorHealthRead,
} from "./http-monitor-health-survey";
import {
	ACCESS_LOG_NAMESPACE,
	ACCESS_LOG_REPORT,
	accessLogQueryPaths,
	type ConsoleMode,
	type ConsoleRequest,
	consolePageLink,
	consoleRequest,
	consoleRequestForMode,
	httpLoadBalancerBootstrapPaths,
	httpLoadBalancerListNamespace,
	SESSION_COOKIE,
	siteMapGraphPaths,
	siteMapNamespace,
	withoutSurveyViewState,
} from "./routes";
import { virtualSiteView } from "./survey-object-bindings";
import { inspectAtiSurveyJson, inspectSurveyJson, isSurveyJson, surveyResponseLimit } from "./survey-response";
import { transitUsageLanding, transitUsageReadPaths, validTransitUsageRead } from "./transit-usage-survey";
import {
	isVirtualSiteMetricsView,
	validVirtualSiteCollectionUsage,
	validVirtualSiteMetricsRead,
	virtualSiteMetricsPath,
} from "./virtual-site-metrics-survey";
import { validWaapDashboardRead, waapReportReads, waapReportScope } from "./waap-survey";

const MAX_BODY = 1024 * 1024;
export const consoleBoundaryHeader = "x-xcsh-console-boundary";
export type ConsoleBoundary =
	| "session-expired"
	| "upstream-authorization"
	| "method-refused"
	| "scope-refused"
	| "missing-subject";
const ttlSeconds = 60 * 60;
const requestHeaders = [
	"accept",
	"if-match",
	"if-modified-since",
	"if-none-match",
	"if-range",
	"if-unmodified-since",
	"range",
] as const;
const responseHeaders = ["content-disposition", "etag", "last-modified", "retry-after", "vary"] as const;
const redirectStatuses = [301, 302, 303, 307, 308];
const isolatedPolicy =
	"connect-src 'self'; frame-src 'self'; form-action 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'";
interface ProxyOptions {
	upstream: string;
	prefix: string;
	token: string;
	signal: AbortSignal;
	mode: ConsoleMode;
	bootstrapReads?: true;
	requestTimeoutMs?: number;
	billingFeatureType?: (name: string) => string | undefined;
	scopedReport?: { path: string; currentPage: () => string | undefined };
	waapReport?: { path: string; currentPage: () => string | undefined };
	auditLogReport?: { path: string; currentPage: () => string | undefined };
	fetch?: typeof globalThis.fetch;
}

export type ConsoleReadResponse = {
	status: number;
	contentType: string;
	gap?: "truncated" | "stream-failed" | "parse-failed";
	body?: Buffer;
	jsonReferences?: string[];
	location?: string;
};

type ResponseObserver = (source: URL, method: string) => ((response: ConsoleReadResponse) => void) | undefined;

export interface ConsoleProxy {
	cachePublicAssets?: true;
	origin: string;
	cookie: string;
	expires: number;
	observeResponses?(observer: ResponseObserver): () => void;
	close(): void;
}

function refuse(res: ServerResponse, status: number, message: string, boundary?: ConsoleBoundary): void {
	if (boundary) res.setHeader(consoleBoundaryHeader, boundary);
	res.writeHead(status, {
		"Content-Type": "text/plain; charset=utf-8",
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	res.end(message);
}

function refuseTunnel(socket: Duplex): void {
	socket.once("error", () => socket.destroy());
	socket.end(
		"HTTP/1.1 501 Not Implemented\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Length: 0\r\n\r\n",
		() => socket.destroy(),
	);
}

async function readBody(req: IncomingMessage, signal: AbortSignal): Promise<Uint8Array | undefined> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of req.iterator({ destroyOnReturn: false })) {
		signal.throwIfAborted();
		size += chunk.length;
		if (size > MAX_BODY) return undefined;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

const graphFieldTypes = {
	field_selector: "object",
	start_time: "string",
	end_time: "string",
	step: "string",
	group_by: "array",
	label_filter: "array",
	namespace: "string",
} as const;

function validSiteMapQuery(value: Record<string, unknown>, namespace: string): boolean {
	if (value.namespace !== undefined && value.namespace !== namespace) return false;
	for (const [key, field] of Object.entries(value)) {
		if (!Object.hasOwn(graphFieldTypes, key) || field === null) return false;
		const actual = Array.isArray(field) ? "array" : typeof field;
		if (actual !== graphFieldTypes[key as keyof typeof graphFieldTypes]) return false;
	}
	return Object.hasOwn(value, "field_selector");
}

function validAccessLogQuery(value: Record<string, unknown>): boolean {
	const { namespace, query, aggs, start_time: start, end_time: end } = value;
	if (
		Object.keys(value).length !== 5 ||
		namespace !== ACCESS_LOG_NAMESPACE ||
		typeof query !== "string" ||
		!aggs ||
		typeof aggs !== "object" ||
		Array.isArray(aggs) ||
		typeof start !== "string" ||
		typeof end !== "string"
	) {
		return false;
	}
	// The observed report requests an explicit one-hour window.
	const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
	return (
		timestamp.test(start) &&
		timestamp.test(end) &&
		Date.parse(end) - Date.parse(start) === 3_600_000 &&
		Date.parse(end) <= Date.now() + 120_000
	);
}

function redirectLocation(
	location: string | null,
	url: URL,
	method: string,
	status: number,
	acceptsHtml: boolean,
	options: ProxyOptions,
): string | undefined {
	if (!location || !URL.canParse(location, url.href)) return undefined;
	const next = new URL(location, url);
	if (next.origin !== options.upstream || next.username || next.password) return undefined;
	const target = next.pathname + next.search;
	if (options.mode === "survey") {
		if (method !== "GET" && method !== "HEAD") return undefined;
		if (!consolePageLink(next.href, options.upstream, options.prefix, "survey")) return undefined;
	} else {
		// Match Fetch's method changes. The browser still sends the follow-up
		// through the same request and body checks.
		const followMethod =
			(status === 303 && method !== "HEAD") || ((status === 301 || status === 302) && method === "POST")
				? "GET"
				: method;
		const follow = consoleRequestForMode(followMethod, target, options.prefix, acceptsHtml, options.mode);
		if (!follow || follow === "method-refused") return undefined;
	}
	return target + next.hash;
}

const reusableAssetType = /^(?:(?:application|text)\/(?:java|ecma)script|text\/css)$/;

function surveyAssetCacheControl(
	request: ConsoleRequest,
	method: string,
	requestHeaders: Headers,
	response: Response,
	contentType: string,
	expires: number,
): string {
	if (
		method !== "GET" ||
		request.kind !== "asset" ||
		request.query ||
		!/^\/cdn\/.*\.(?:m?js|css)$/.test(request.path) ||
		!reusableAssetType.test(contentType) ||
		response.status !== 200 ||
		response.headers.has("set-cookie") ||
		requestHeaders.has("range") ||
		Array.from(requestHeaders.keys()).some(name => name.startsWith("if-"))
	)
		return "no-store";
	const vary = response.headers.get("vary")?.trim().toLowerCase();
	if (vary && vary !== "accept-encoding") return "no-store";
	const directives =
		response.headers
			.get("cache-control")
			?.toLowerCase()
			.split(",")
			.map(value => value.trim()) ?? [];
	if (!directives.includes("public") || directives.some(value => /^(?:private|no-store|no-cache)(?:=|$)/.test(value)))
		return "no-store";
	const freshness = directives.filter(value => value.startsWith("max-age="));
	if (freshness.length !== 1 || !/^max-age=\d+$/.test(freshness[0]!)) return "no-store";
	const maxAge = Number(freshness[0]!.slice(8));
	const age = Number(response.headers.get("age") ?? "0");
	if (!Number.isSafeInteger(maxAge) || !Number.isSafeInteger(age) || age < 0) return "no-store";
	const now = Math.floor(Date.now() / 1000);
	const date = Date.parse(response.headers.get("date") ?? "");
	const apparentAge = Number.isFinite(date) ? Math.max(0, now - Math.floor(date / 1000)) : 0;
	const lifetime = Math.min(maxAge - Math.max(age, apparentAge), expires - now);
	return lifetime > 0 ? `private, max-age=${lifetime}` : "no-store";
}

async function forward(
	req: IncomingMessage,
	res: ServerResponse,
	origin: string,
	cookie: string,
	expires: number,
	options: ProxyOptions,
	observer?: ResponseObserver,
): Promise<void> {
	if (options.signal.aborted || Date.now() >= expires * 1000)
		return refuse(res, 403, "Console session expired. Reopen with /chrome-console.", "session-expired");
	if (
		req.headers.host !== new URL(origin).host ||
		req.headers.cookie
			?.split(/;\s*/)
			.filter(value => value.startsWith(`${SESSION_COOKIE}=`))
			.join() !== `${SESSION_COOKIE}=${cookie}`
	) {
		return refuse(res, 403, "Console browser session required.", "scope-refused");
	}
	// Some HTTP implementations deliver unsupported handshake requests to the
	// ordinary handler. Never turn a requested transport into an API read.
	if (req.method === "CONNECT" || req.headers.upgrade !== undefined) {
		res.setHeader("Connection", "close");
		return refuse(res, 501, "Console proxy transport is unsupported.");
	}
	const method = req.method ?? "";
	const safeMethod = method === "GET" || method === "HEAD";
	const target = req.url ?? "";
	const acceptsHtml = req.headers.accept?.includes("text/html") ?? false;
	const surveyQuery = options.mode === "survey" && options.bootstrapReads && method === "POST";
	const scopedReport = options.scopedReport;
	const dnsRequested = surveyQuery ? scopedReport?.path : undefined;
	const dnsZoneLanding = dnsRequested ? dnsZoneMetricsLanding(dnsRequested) : undefined;
	const dnsPage =
		dnsRequested && (dnsZoneLanding || dnsPerformanceRoute(dnsRequested)) ? scopedReport?.currentPage() : undefined;
	const dnsBase = origin + options.prefix;
	const dnsPath = dnsPage?.startsWith(dnsBase) ? dnsPage.slice(dnsBase.length) : undefined;
	const dnsRead =
		dnsPath && (dnsZoneLanding ? dnsPath === dnsZoneLanding : dnsPerformanceRoute(dnsPath))
			? dnsPerformanceOperation(options.prefix, dnsPath, target)
			: undefined;
	const billingDuration = surveyQuery && scopedReport ? billingSummaryDuration(scopedReport.path) : undefined;
	const billingReport = billingDuration === undefined ? undefined : scopedReport;
	const billingActive = (current = billingReport?.currentPage()) => {
		if (!billingReport) return false;
		const base = origin + options.prefix;
		return (
			current === base + billingReport.path ||
			(billingReport.path === BILLING_USAGE_DETAILS &&
				current?.startsWith(base + "/web/") &&
				current.endsWith("/details") &&
				billingUsageFeature(current.slice(base.length)) !== undefined)
		);
	};
	const billingRequest = billingReport && target === options.prefix + BILLING_USAGE_SUMMARY_READ && billingActive();
	const billingPage =
		target === options.prefix + BILLING_USAGE_DETAILS_READ ? billingReport?.currentPage() : undefined;
	const billingOrigin = origin + options.prefix;
	const billingFeature =
		billingPage?.startsWith(billingOrigin + "/web/") && billingActive(billingPage)
			? billingUsageFeature(billingPage.slice(billingOrigin.length))
			: undefined;
	const billingType = billingFeature ? options.billingFeatureType?.(billingFeature) : undefined;
	const csdScope = surveyQuery && scopedReport ? csdSurveyScope(scopedReport.path) : undefined;
	const csdActive = () => csdScope && scopedReport?.currentPage() === `${origin}${options.prefix}${csdScope.landing}`;
	const csdRead = csdScope && csdActive() && target === csdSurveyReadPath(options.prefix, csdScope);
	const alertsHistory = surveyQuery && scopedReport ? alertsHistoryScope(scopedReport.path) : undefined;
	const alertsActive = () =>
		alertsHistory && scopedReport?.currentPage() === `${origin}${options.prefix}${alertsHistory.landing}`;
	const alertsRead =
		alertsHistory &&
		alertsActive() &&
		target === alertsHistoryAggregationPath(options.prefix, alertsHistory.namespace)
			? alertsHistory
			: undefined;
	const transitLanding = surveyQuery && scopedReport ? transitUsageLanding(scopedReport.path) : undefined;
	const transitActive = () => scopedReport?.currentPage() === `${origin}${options.prefix}${transitLanding}`;
	const transitRequest =
		transitLanding && transitActive() && transitUsageReadPaths(options.prefix).includes(target)
			? consoleRequest(method, target, options.prefix, acceptsHtml)
			: undefined;
	const botReportNamespace = surveyQuery && scopedReport ? botReportHistoryNamespace(scopedReport.path) : undefined;
	const botReportActive = () => scopedReport?.currentPage() === origin + options.prefix + scopedReport?.path;
	const botReportRead =
		botReportNamespace !== undefined &&
		botReportActive() &&
		target === botReportHistoryReadPath(options.prefix, botReportNamespace);
	const activePath =
		surveyQuery && scopedReport?.currentPage() === `${origin}${options.prefix}${scopedReport?.path}`
			? scopedReport?.path
			: undefined;
	const botDefenseRead = activePath ? botDefenseSurveyRead(activePath, options.prefix) : undefined;
	const scopedBotDefenseRead = botDefenseRead?.path === target ? botDefenseRead : undefined;
	const securityView = surveyQuery && scopedReport ? httpLoadBalancerSecurityView(scopedReport.path) : undefined;
	const monitoringRead = securityView ? httpSecurityReads(options.prefix, securityView).get(target) : undefined;
	const securityViewActive = () => {
		const expected = origin + options.prefix + scopedReport?.path;
		const current = scopedReport?.currentPage();
		if (monitoringRead === "alerts-history") return current === expected + ";scope=all";
		return (
			current === expected ||
			(securityView && current === origin + options.prefix + securityView.landing) ||
			(securityView?.view === "ddos" &&
				current?.startsWith(origin + options.prefix + "/web/") &&
				withoutSurveyViewState(current.slice(origin.length + options.prefix.length)) === securityView.landing) ||
			(securityView?.view === "alerts" &&
				(current === expected + ";scope=all" || current === expected + ";scope=active"))
		);
	};
	const httpSecurityRead = monitoringRead && securityViewActive() ? monitoringRead : undefined;
	const atiRead = activePath ? atiSurveyReads(options.prefix, activePath)?.get(target) : undefined;
	const httpMonitorNamespace = surveyQuery && scopedReport ? httpMonitorViewNamespace(scopedReport.path) : undefined;
	const httpMonitorActive = () =>
		httpMonitorNamespace !== undefined &&
		scopedReport?.currentPage() === origin + options.prefix + allHttpMonitorsPath(httpMonitorNamespace);
	const httpMonitorHealthRead =
		httpMonitorNamespace !== undefined &&
		target === httpMonitorHealthReadPath(options.prefix, httpMonitorNamespace) &&
		httpMonitorActive();
	const cdnRequests = surveyQuery && scopedReport ? cdnRequestsView(scopedReport.path) : undefined;
	const cdnRequestsActive = () =>
		cdnRequests && scopedReport && scopedReport.currentPage() === origin + options.prefix + scopedReport.path;
	const cdnRequestsRead =
		cdnRequests && cdnRequestsActive()
			? cdnRequestsReads(options.prefix, cdnRequests.namespace).get(target)
			: undefined;
	const cdnNamespace = activePath ? cdnPerformanceNamespace(activePath) : undefined;
	const cdnRead = cdnNamespace && target === cdnPerformanceReadPath(options.prefix, cdnNamespace);
	const loadBalancerNamespace =
		surveyQuery && scopedReport ? httpLoadBalancerListNamespace(scopedReport.path) : undefined;
	const loadBalancerReads = loadBalancerNamespace
		? httpLoadBalancerBootstrapPaths(options.prefix, loadBalancerNamespace)
		: undefined;
	const httpLoadBalancerActive = () => scopedReport?.currentPage() === origin + options.prefix + scopedReport?.path;
	const httpLoadBalancerRead =
		loadBalancerReads &&
		(target === loadBalancerReads.securityEvents || target === loadBalancerReads.serviceGraph) &&
		httpLoadBalancerActive()
			? loadBalancerNamespace
			: undefined;
	const virtualSite = surveyQuery && scopedReport ? virtualSiteView(scopedReport.path) : undefined;
	const virtualBase = virtualSite ? origin + options.prefix + virtualSite.base : undefined;
	const virtualPage = virtualBase ? scopedReport?.currentPage() : undefined;
	const virtualCollectionUsage =
		virtualSite &&
		virtualPage === origin + options.prefix + virtualSite.collection &&
		target === virtualSiteMetricsPath(options.prefix, virtualSite.namespace, "pod");
	const virtualSubview =
		virtualBase && virtualPage?.startsWith(virtualBase + "/") ? virtualPage.slice(virtualBase.length + 1) : undefined;
	const virtualMetric =
		virtualSite &&
		virtualSubview &&
		(virtualSite.namespace === "default" || virtualSite.subview === virtualSubview) &&
		isVirtualSiteMetricsView(virtualSubview) &&
		target === virtualSiteMetricsPath(options.prefix, virtualSite.namespace, virtualSubview)
			? { namespace: virtualSite.namespace, view: virtualSubview }
			: undefined;
	const virtualGraphActive = () =>
		virtualBase &&
		(virtualSite?.namespace === "default" || !virtualSite?.subview || virtualSite.subview === "site_map") &&
		scopedReport?.currentPage() === virtualBase + "/site_map";
	const virtualGraphNamespace = virtualGraphActive() ? virtualSite?.namespace : undefined;
	const distributedPage = surveyQuery ? scopedReport?.currentPage() : undefined;
	const distributedBase = origin + options.prefix;
	const distributedRead =
		scopedReport &&
		distributedPage?.startsWith(distributedBase + "/web/") &&
		distributedAppsActiveReads(
			scopedReport.path,
			distributedPage.slice(distributedBase.length),
			options.prefix,
		).includes(target);
	const graphNamespace =
		virtualGraphNamespace ?? (distributedRead ? "default" : activePath ? siteMapNamespace(activePath) : undefined);
	const graphRead = graphNamespace !== undefined && siteMapGraphPaths(options.prefix, graphNamespace).includes(target);
	const accessLogRead =
		(activePath === ACCESS_LOG_REPORT || distributedRead) && accessLogQueryPaths(options.prefix).includes(target);
	const selected = options.waapReport;
	const waapScope = surveyQuery && selected ? waapReportScope(selected.path) : undefined;
	const reportActive = () => selected?.currentPage() === `${origin}${options.prefix}${selected?.path}`;
	const waapRead = waapScope && reportActive() ? waapReportReads(options.prefix, waapScope).get(target) : undefined;
	const auditReport = options.auditLogReport;
	const auditScope = surveyQuery && auditReport ? auditLogSurveyScope(auditReport.path) : undefined;
	const auditActive = () => auditReport?.currentPage() === `${origin}${options.prefix}${auditReport?.path}`;
	const auditRead = auditScope && auditActive() && auditSurveyReadPaths(options.prefix, auditScope).includes(target);
	const cdnRequest = cdnRead ? consoleRequest(method, target, options.prefix, acceptsHtml) : undefined;
	const metricsRequest = cdnRequest ?? transitRequest;
	const request = metricsRequest
		? { ...metricsRequest, jsonBody: "required" as const }
		: alertsRead ||
				auditRead ||
				dnsRead ||
				billingRequest ||
				billingType ||
				csdRead ||
				virtualMetric ||
				virtualCollectionUsage ||
				atiRead ||
				botReportRead ||
				scopedBotDefenseRead ||
				httpSecurityRead ||
				httpMonitorHealthRead ||
				cdnRequestsRead
			? { kind: "api" as const, path: target, query: "", jsonBody: "required" as const }
			: httpLoadBalancerRead
				? { kind: "api" as const, path: target, query: "", jsonBody: "required" as const }
				: waapRead
					? consoleRequestForMode(method, target, options.prefix, acceptsHtml, "preview")
					: graphRead || accessLogRead
						? consoleRequest(method, target, options.prefix, acceptsHtml)
						: consoleRequestForMode(
								method,
								target,
								options.prefix,
								acceptsHtml,
								options.mode,
								options.bootstrapReads,
							);
	if (request === "method-refused") {
		const message =
			options.mode === "survey"
				? "Console survey request method refused."
				: "Console read-only request method refused.";
		return refuse(res, 405, message, "method-refused");
	}
	if (
		(req.headers.origin !== undefined && req.headers.origin !== origin) ||
		(!safeMethod && req.headers.origin !== origin) ||
		(req.headers["sec-fetch-site"] !== undefined && !["same-origin", "none"].includes(req.headers["sec-fetch-site"]))
	)
		return refuse(res, 403, "Console request origin refused.", "scope-refused");
	if (!request) return refuse(res, 403, "Outside the active Console context.", "scope-refused");
	const disconnect = new AbortController();
	const deadline = AbortSignal.timeout(options.requestTimeoutMs ?? 30_000);
	const signal = AbortSignal.any([options.signal, disconnect.signal, deadline]);
	res.on("close", () => {
		if (!res.writableFinished) disconnect.abort();
	});
	const headers = new Headers({ Authorization: `APIToken ${options.token}` });
	for (const header of requestHeaders) {
		const value = req.headers[header];
		if (typeof value === "string") headers.set(header, value);
	}
	const lastEventId = req.headers["last-event-id"];
	if (
		method === "GET" &&
		request.kind === "api" &&
		headers.get("accept") === "text/event-stream" &&
		typeof lastEventId === "string"
	) {
		headers.set("Last-Event-ID", lastEventId);
	}
	// Fetch decodes content codings. Preserve byte offsets by asking for the
	// identity representation whenever Chrome sends a Range request.
	if (headers.has("range")) headers.set("Accept-Encoding", "identity");
	let body: Uint8Array | undefined;
	if (!safeMethod) {
		let bytes: Uint8Array | undefined;
		try {
			if (Number(req.headers["content-length"] ?? 0) <= MAX_BODY) {
				bytes = await untilAborted(signal, () => readBody(req, signal));
			}
		} catch (error) {
			if (!deadline.aborted || options.signal.aborted || disconnect.signal.aborted) throw error;
			res.setHeader("Connection", "close");
			return refuse(res, 408, "The Console browser did not send the complete request body before the deadline.");
		}
		if (!bytes) {
			res.setHeader("Connection", "close");
			return refuse(res, 413, "Console API request exceeds the size limit.");
		}
		const type = req.headers["content-type"];
		if (graphRead && !bytes.length) return refuse(res, 400, "Site Map graph reads require a JSON object.");
		if (accessLogRead && !bytes.length) return refuse(res, 400, "Access Logs reads require a JSON query.");
		if (request.jsonBody === "required" && !bytes.length)
			return refuse(res, 400, "Console read requests require a JSON object.");
		if ((request.jsonBody || graphRead || accessLogRead) && bytes.length) {
			if (type?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
				return refuse(res, 415, "Console read requests require JSON.");
			try {
				const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
				if (!value || typeof value !== "object" || Array.isArray(value))
					return refuse(res, 400, "Console read requests require a JSON object.");
				if (virtualCollectionUsage && !validVirtualSiteCollectionUsage(value as Record<string, unknown>))
					return refuse(
						res,
						400,
						"Virtual Sites collection usage requires a literal site and the one-hour CPU and memory query.",
					);
				if (
					virtualMetric &&
					!validVirtualSiteMetricsRead(
						value as Record<string, unknown>,
						virtualMetric.namespace,
						virtualMetric.view,
					)
				)
					return refuse(res, 400, "Virtual Site metrics read does not match the active view or query window.");
				if (atiRead && !validAtiSurveyRead(value as Record<string, unknown>, atiRead))
					return refuse(res, 400, "ATI read does not match the selected report and query.");
				if (
					botReportRead &&
					(Object.keys(value).length !== 2 ||
						!("namespace" in value) ||
						value.namespace !== botReportNamespace ||
						!("include_all" in value) ||
						value.include_all !== true)
				)
					return refuse(res, 400, "Bot Defense Report History requires the verified namespace and report query.");
				if (
					scopedBotDefenseRead &&
					!validBotDefenseSurveyRead(value as Record<string, unknown>, scopedBotDefenseRead)
				)
					return refuse(res, 400, "Bot Defense read does not match the selected view or namespace.");
				if (httpMonitorHealthRead && !validHttpMonitorHealthRead(value as Record<string, unknown>))
					return refuse(res, 400, "HTTP Monitor Health requires the selected namespace’s monitor names.");
				if (
					httpSecurityRead === "suspicious-user-logs" &&
					securityView &&
					suspiciousUserLogHasNoSubject(value as Record<string, unknown>, securityView)
				)
					return refuse(
						res,
						400,
						"Console did not identify the load balancer for this detail read.",
						"missing-subject",
					);
				if (
					httpSecurityRead &&
					securityView &&
					!validHttpSecurityRead(value as Record<string, unknown>, httpSecurityRead, securityView)
				)
					return refuse(res, 400, "Security Monitoring read does not match the selected load balancer and view.");
				if (httpLoadBalancerRead) {
					const query = value as Record<string, unknown>;
					const valid =
						target === loadBalancerReads?.securityEvents
							? validWaapDashboardRead(query, "data/app_security/events/aggregation", httpLoadBalancerRead)
							: validSiteMapQuery(query, httpLoadBalancerRead) &&
								typeof query.start_time === "string" &&
								/^\d{10}$/.test(query.start_time) &&
								typeof query.end_time === "string" &&
								/^\d{10}$/.test(query.end_time) &&
								Number(query.start_time) < Number(query.end_time);
					if (!valid)
						return refuse(res, 400, "HTTP Load Balancers read does not match the selected namespace and query.");
				}
				if (graphRead && !validSiteMapQuery(value as Record<string, unknown>, graphNamespace))
					return refuse(res, 400, "Site Map graph read does not match the selected namespace or query shape.");
				if (
					waapRead &&
					waapScope &&
					!validWaapDashboardRead(value as Record<string, unknown>, waapRead, waapScope.namespace)
				)
					return refuse(res, 400, "WAAP dashboard read does not match the selected namespace or query shape.");
				if (
					auditRead &&
					auditScope &&
					!validAuditLogRead(value as Record<string, unknown>, auditScope, target.endsWith("/aggregation"))
				)
					return refuse(res, 400, "Audit Logs read does not match the selected report or window.");
				if (
					cdnRequestsRead &&
					cdnRequests &&
					!validCdnRequestsRead(value as Record<string, unknown>, cdnRequestsRead, cdnRequests)
				)
					return refuse(res, 400, "CDN Requests read does not match the selected distribution and query shape.");
				if (cdnNamespace && cdnRequest && !validCdnPerformanceRead(value as Record<string, unknown>, cdnNamespace))
					return refuse(res, 400, "CDN metrics read does not match the selected namespace or report query.");
				if (
					billingRequest &&
					(billingDuration === undefined ||
						!validBillingSummaryRead(value as Record<string, unknown>, billingDuration))
				)
					return refuse(res, 400, "Billing Usage requires the verified summary window of the selected report.");
				if (
					billingType &&
					(billingDuration === undefined ||
						!validBillingDetailsRead(value as Record<string, unknown>, billingType, billingDuration))
				)
					return refuse(res, 400, "Billing Usage Details require the verified feature and selected time window.");
				if (alertsRead && !validAlertsHistoryRead(value as Record<string, unknown>, alertsRead))
					return refuse(res, 400, "Alerts History read does not match the selected namespace or query shape.");
				if (
					csdRead &&
					csdScope &&
					!validCsdSurveyRead(value as Record<string, unknown>, csdScope.namespace, csdScope.dashboard)
				)
					return refuse(res, 400, "Client-Side Defense read does not match the selected namespace or list query.");
				if (dnsRead && !validDnsPerformanceRead(value as Record<string, unknown>, dnsRead))
					return refuse(res, 400, "DNS Performance read does not match the selected chart or query window.");
				if (transitRequest && !validTransitUsageRead(value as Record<string, unknown>, target))
					return refuse(res, 400, "Transit Usage read does not match the selected report or query shape.");
				if (accessLogRead && !validAccessLogQuery(value as Record<string, unknown>))
					return refuse(
						res,
						400,
						"Access Logs read does not match the selected namespace or one-hour query shape.",
					);
			} catch {
				return refuse(res, 400, "Console read requests require a JSON object.");
			}
		}
		if (bytes.length) {
			if (!type) return refuse(res, 415, "Console API request body requires a content type.");
			body = bytes;
			headers.set("Content-Type", type);
		}
	}
	if (cdnRequest && scopedReport?.currentPage() !== origin + options.prefix + activePath)
		return refuse(res, 405, "The selected CDN Performance report is no longer active.", "method-refused");
	if ((virtualMetric || virtualCollectionUsage) && scopedReport?.currentPage() !== virtualPage)
		return refuse(res, 405, "The selected Virtual Site workload view is no longer active.", "method-refused");
	if (distributedRead && scopedReport?.currentPage() !== distributedPage)
		return refuse(res, 405, "The selected Distributed Apps view is no longer active.", "method-refused");
	if (graphRead && virtualBase && !virtualGraphActive())
		return refuse(res, 405, "The selected Virtual Site map is no longer active.", "method-refused");
	if (billingType && billingReport?.currentPage() !== billingPage)
		return refuse(res, 405, "The selected Billing Usage feature is no longer active.", "method-refused");
	if (billingRequest && !billingActive())
		return refuse(res, 405, "The selected Billing Usage report is no longer active.", "method-refused");
	if (cdnRequestsRead && !cdnRequestsActive())
		return refuse(res, 405, "The selected CDN Requests view is no longer active.", "method-refused");
	if (alertsRead && !alertsActive())
		return refuse(res, 405, "The selected Alerts History view is no longer active.", "method-refused");
	if (csdRead && !csdActive())
		return refuse(res, 405, "The selected Client-Side Defense report is no longer active.", "method-refused");
	if (atiRead && scopedReport?.currentPage() !== origin + options.prefix + activePath)
		return refuse(res, 405, "The selected ATI report is no longer active.", "method-refused");
	if (scopedBotDefenseRead && !botReportActive())
		return refuse(res, 405, "The selected Bot Defense view is no longer active.", "method-refused");
	if (botReportRead && !botReportActive())
		return refuse(res, 405, "The selected Bot Defense Report History view is no longer active.", "method-refused");
	if (httpMonitorHealthRead && !httpMonitorActive())
		return refuse(res, 405, "The All Monitors view is no longer active.", "method-refused");
	if (graphRead && virtualGraphNamespace && !virtualGraphActive())
		return refuse(res, 405, "The selected Virtual Site map is no longer active.", "method-refused");
	if (dnsRead && scopedReport?.currentPage() !== dnsPage)
		return refuse(res, 405, "The selected DNS Performance view is no longer active.", "method-refused");
	if (transitRequest && !transitActive())
		return refuse(res, 405, "The selected Transit Usage report is no longer active.", "method-refused");
	if (httpSecurityRead && !securityViewActive())
		return refuse(res, 405, "The selected Security Monitoring view is no longer active.", "method-refused");
	if (httpLoadBalancerRead && !httpLoadBalancerActive())
		return refuse(res, 405, "The selected HTTP Load Balancers view is no longer active.", "method-refused");
	if (waapRead && !reportActive())
		return refuse(res, 405, "The selected WAAP report is no longer active.", "method-refused");
	if (auditRead && !auditActive())
		return refuse(res, 405, "The selected Audit Logs report is no longer active.", "method-refused");
	const url = new URL(options.upstream + request.path + request.query);
	// Bind the observation to the action that issued the browser request.
	const capture = observer?.(new URL(target, options.upstream), method);
	let upstream: Response | undefined;
	try {
		signal.throwIfAborted();
		upstream = await (options.fetch ?? fetch)(url.href, { method, headers, body, redirect: "manual", signal });
		signal.throwIfAborted();
		if ([401, 403].includes(upstream.status)) {
			return refuse(
				res,
				upstream.status,
				"XC refused this Console request. Check the active /login and its API token permissions.",
				"upstream-authorization",
			);
		}
		if (redirectStatuses.includes(upstream.status)) {
			const location = redirectLocation(
				upstream.headers.get("location"),
				url,
				method,
				upstream.status,
				acceptsHtml,
				options,
			);
			if (!location) return refuse(res, 502, "XC Console redirect outside the active context.");
			res.writeHead(upstream.status, { Location: location, "Cache-Control": "no-store" });
			capture?.({ status: upstream.status, contentType: "", location });
			res.end();
			return;
		}
		const upstreamType = upstream.headers.get("content-type");
		const type = upstreamType ?? "application/octet-stream";
		const contentType = type.split(";", 1)[0]!.trim().toLowerCase();
		if (request.jsonBody === "required" && upstream.ok && !isSurveyJson(contentType)) {
			return refuse(res, 502, "XC returned an unexpected content type for a Console data request.");
		}
		if (request.kind !== "page" && /(?:html|svg)/i.test(type) && request.kind !== "asset") {
			return refuse(res, 502, "Unexpected Console API response.");
		}
		if (request.kind === "asset" && contentType === "text/html") {
			// An automatic favicon lookup can receive the Console's HTML fallback.
			if (request.path === "/favicon.ico" && (upstream.ok || upstream.status === 404))
				return refuse(res, 404, "Console favicon is unavailable.");
			return refuse(res, 502, "Unexpected Console asset response.");
		}
		const encoding = upstream.headers.get("content-encoding")?.trim().toLowerCase();
		const identity = !encoding || encoding === "identity";
		if (!identity && upstream.status === 206) return refuse(res, 502, "XC returned an encoded partial response.");
		const policy = upstream.headers
			.get("content-security-policy")
			?.replace(/(?:^|;)\s*upgrade-insecure-requests\s*(?=;|$)/gi, "");
		res.setHeader("Content-Security-Policy", policy?.trim() ? [policy, isolatedPolicy] : isolatedPolicy);
		res.setHeader(
			"Cache-Control",
			options.mode === "survey"
				? surveyAssetCacheControl(request, method, headers, upstream, contentType, expires)
				: "no-store",
		);
		if (upstreamType || upstream.body) res.setHeader("Content-Type", type);
		for (const name of responseHeaders) {
			const value = upstream.headers.get(name);
			if (value !== null) res.setHeader(name, value);
		}
		if (identity) {
			for (const name of ["accept-ranges", "content-range"]) {
				const value = upstream.headers.get(name);
				if (value !== null) res.setHeader(name, value);
			}
			const length = upstream.headers.get("content-length");
			if (length && /^\d+$/.test(length) && upstream.status !== 204 && upstream.status !== 304)
				res.setHeader("Content-Length", length);
		}
		res.setHeader("X-Content-Type-Options", "nosniff");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.statusCode = upstream.status;
		const captureGraphUnavailable =
			distributedRead && graphRead && upstream.status === 404 && isSurveyJson(contentType);
		if (method === "HEAD" || !upstream.body) res.end();
		else if (
			capture &&
			(captureGraphUnavailable || (upstream.ok && (contentType === "text/html" || isSurveyJson(contentType))))
		) {
			// Inspect the same decoded bytes Chrome receives. JSON needs only the
			// validated reference strings, while HTML keeps its bounded body capture.
			const json = !atiRead && isSurveyJson(contentType) ? inspectSurveyJson(url) : undefined;
			const chunks: Buffer[] = [];
			let size = 0;
			const tap = new TransformStream<Uint8Array, Uint8Array>({
				async transform(chunk, controller) {
					if (json) await json.write(chunk);
					else {
						size += chunk.byteLength;
						if (size <= surveyResponseLimit) chunks.push(Buffer.from(chunk));
						else chunks.length = 0;
					}
					controller.enqueue(chunk);
				},
			});
			try {
				await pipeline(Readable.fromWeb(upstream.body.pipeThrough(tap)), res, { signal });
				let evidence: Partial<ConsoleReadResponse>;
				if (json) evidence = await json.finish();
				else if (size > surveyResponseLimit) evidence = { gap: "truncated" };
				else {
					const body = Buffer.concat(chunks);
					evidence = atiRead ? await inspectAtiSurveyJson(url, body) : { body };
				}
				capture({ status: upstream.status, contentType, ...evidence });
			} catch (error) {
				capture({ status: upstream.status, contentType, gap: "stream-failed" });
				throw error;
			} finally {
				json?.close();
			}
		} else await pipeline(Readable.fromWeb(upstream.body), res, { signal });
	} catch (error) {
		if (
			!res.headersSent &&
			!res.destroyed &&
			deadline.aborted &&
			!options.signal.aborted &&
			!disconnect.signal.aborted
		)
			return refuse(res, 504, "XC did not respond before the Console request deadline.");
		throw error;
	} finally {
		if (upstream && !upstream.bodyUsed) await upstream.body?.cancel().catch(() => {});
	}
}

export async function startConsoleProxy(options: ProxyOptions): Promise<ConsoleProxy> {
	options.signal.throwIfAborted();
	const cookie = randomBytes(32).toString("base64url");
	const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
	let origin = "";
	let observer: ResponseObserver | undefined;
	const server = createServer(
		{ requestTimeout: 30_000, headersTimeout: 10_000, maxHeaderSize: 16_384 },
		(req, res) => {
			void forward(req, res, origin, cookie, expires, options, observer).catch(() => {
				if (res.destroyed) return;
				if (res.headersSent || options.signal.aborted) res.destroy();
				else refuse(res, 502, "XC Console request failed.");
			});
		},
	);
	server.on("upgrade", (_request, socket) => refuseTunnel(socket));
	server.on("connect", (_request, socket) => refuseTunnel(socket));
	const close = () => {
		clearTimeout(expiry);
		options.signal.removeEventListener("abort", close);
		server.close();
		server.closeAllConnections();
	};
	const expiry = setTimeout(close, ttlSeconds * 1000);
	expiry.unref();
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", reject);
				resolve();
			});
		});
		options.signal.throwIfAborted();
		const bound = server.address();
		if (!bound || typeof bound === "string") throw new Error("Console loopback listener unavailable.");
		origin = `http://xcsh-${randomBytes(16).toString("hex")}.localhost:${bound.port}`;
		options.signal.addEventListener("abort", close, { once: true });
		return {
			origin,
			cookie,
			expires,
			close,
			...(options.mode === "survey" && {
				cachePublicAssets: true as const,
				observeResponses(listener: ResponseObserver) {
					if (observer) throw new Error("A Console response observer is already active.");
					observer = listener;
					return () => {
						if (observer === listener) observer = undefined;
					};
				},
			}),
		};
	} catch (error) {
		close();
		throw error;
	}
}
