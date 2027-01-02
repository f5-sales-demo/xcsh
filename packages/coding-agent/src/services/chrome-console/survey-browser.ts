import { setTimeout as delay } from "node:timers/promises";
import type { CDPSession, HTTPRequest, HTTPResponse, Page } from "puppeteer-core";
import type { OpenAPISpec } from "../../internal-urls/api-spec-types";
import { consoleInventoryRoutes, namedInventoryItem, scopedInventoryCollection } from "../console-inventory";
import type { XCSHApiClient } from "../xcsh-api-client";
import { alertsHistoryAggregationPath, alertsHistoryScope } from "./alerts-history-survey";
import { type AtiMonthlyRead, atiMonthlyQuery, atiSurveyReads, confirmedAtiMonthlyCancellations } from "./ati-survey";
import { auditLogQueryPaths, auditLogSurveyScope, auditSurveyReadPaths } from "./audit-survey";
import {
	BILLING_USAGE_DETAILS,
	BILLING_USAGE_DETAILS_READ,
	BILLING_USAGE_OVERVIEW,
	BILLING_USAGE_SUMMARY_READ,
	billingSummaryDuration,
	billingUsageFeature,
	billingUsageRoute,
} from "./billing-usage-survey";
import { botDefenseSurveyRead } from "./bot-defense-survey";
import { botReportHistoryNamespace, botReportHistoryReadPath } from "./bot-report-history";
import {
	cdnPerformanceNamespace,
	cdnPerformanceReadPath,
	cdnRequestsReads,
	cdnRequestsView,
	validCdnRequestsRead,
} from "./cdn-performance-survey";
import { csdNetworkList, csdScriptReadQuery, csdSurveyReadPath, csdSurveyScope } from "./csd-survey";
import { distributedAppsSurvey } from "./distributed-apps-survey";
import {
	DNS_PERFORMANCE_REQUESTS,
	DNS_SECONDARY_ZONES,
	dnsPerformanceReadPaths,
	dnsPerformanceRoute,
	dnsZoneMetricsLanding,
	dnsZoneSibling,
} from "./dns-performance-survey";
import {
	httpLoadBalancerSecurityView,
	httpSecurityReads,
	httpSecurityTabs,
	validHttpSecurityRead,
} from "./http-load-balancer-security-survey";
import { allHttpMonitorsPath, httpMonitorHealthReadPath, httpMonitorViewNamespace } from "./http-monitor-health-survey";
import { type ConsoleProxy, consoleBoundaryHeader } from "./proxy";
import {
	ACCESS_LOG_REPORT,
	accessLogQueryPaths,
	consolePageLink,
	HOME,
	httpLoadBalancerBootstrapPaths,
	httpLoadBalancerListNamespace,
	siteMapGraphPaths,
	siteMapNamespace,
	surveyFilterValue,
	withoutSurveyViewState,
} from "./routes";
import {
	isNamespaceAlertPoliciesDrawer,
	NAMESPACE_DETAIL_TEMPLATE,
	SUPPORT_DETAIL_TEMPLATE,
	supportDetailReadPath,
	virtualSiteTabSubview,
	virtualSiteView,
} from "./survey-object-bindings";
import {
	retryAfterMs,
	type SurveyCatalog,
	type SurveyFixture,
	type SurveyJob,
	type SurveyResult,
} from "./survey-queue";
import { confirmedReadCancellations, type SurveyRead } from "./survey-read-cancellations";
import { collectConsoleResponseReferences } from "./survey-response";
import { SurveySessionExpired } from "./survey-session";
import { tcpLoadBalancerSurvey } from "./tcp-load-balancer-survey";
import { transitUsageLanding, transitUsageReadPaths } from "./transit-usage-survey";
import {
	isVirtualSiteMetricsView,
	virtualSiteMetricsPath,
	virtualSiteMetricsPaths,
} from "./virtual-site-metrics-survey";
import { waapReportReads, waapReportScope } from "./waap-survey";

type Subject = SurveyFixture & { kind?: string };
type Control = {
	role: string;
	label: string;
	hierarchy: string[];
	href?: string;
	selector?: string;
	action?: "select" | "expand" | "hover" | "page";
	notificationToggle?: true;
	panel?: string;
	open: boolean;
	panelVisible: boolean;
	selected: boolean;
	focused?: true;
};
type Structure = {
	title: string;
	headings: string[];
	breadcrumbs: string[];
	tableHeaders: string[];
	fields: {
		label: string;
		type: string;
		required: boolean;
		constraints: Record<string, string>;
		selector?: string;
	}[];
	controls: Control[];
	subjectVerified: boolean;
	readOnlyDrawerSubject: boolean;
	drawerFormVisible: boolean;
	cdnPerformanceLoadBalancerVisible: boolean;
	filterRestored: boolean;
	homeWorkspaceSection?: string[];
	tableState: number;
	pageRange?: { first: number; last: number; total: number };
	notificationsOpen: boolean;
	notificationControlUnavailable: boolean;
	refusalToast?: RefusalToast;
	siteMapVisible: boolean;
	distributedAppsViewVisible?: boolean;
	accessLogsVisible: boolean;
	auditLogsVisible: boolean;
	auditFilterRestored: boolean;
	maliciousUsersVisible: boolean;
	botPolicyTableVisible: boolean;
	botDetectionRulesVisible: boolean;
	botCoverageNoApplications: boolean;
	httpMonitorEmptyState: boolean;
	tcpAlertsVisible: boolean;
	tcpDashboardVisible: boolean;
	vsuiListboxCount: number;
	loading: boolean;
};
type RequestStatus = {
	method: string;
	resource: string;
	status?: number;
	retryAfter?: string;
	refusedPath?: string;
	boundary?: string;
};
export type SurveyCapturePhase = "initial" | "toast-blocked" | "toast-dismissed" | "control-transition";
type Target = {
	page: Page;
	proxy: ConsoleProxy;
	prefix: string;
	path: string;
	template: string;
	catalog: SurveyCatalog;
	mode: "direct" | "managed_support";
	subject?: Subject;
	inventoryContext?: {
		client: Pick<XCSHApiClient, "readConsoleInventory"> &
			Partial<Pick<XCSHApiClient, "readOriginPoolInventoryObject" | "readCdnDistributionInventory">>;
		tenant: string;
		tenantId: string;
	};
	signal: AbortSignal;
	discover?: boolean;
	maxPages?: number;
	progress?: SurveyProgress;
	onProgress?: (progress: SurveyProgress, discovered: SurveyJob[]) => Promise<void>;
	capture?: (phase: SurveyCapturePhase) => Promise<void>;
	// A shorter budget can be supplied by the Chrome fixtures.
	timeout?: { navigation: number; action: number };
};

const noAction =
	/^(?:add|create|edit|new|delete|remove|clone|duplicate|import|apply|submit|save|reset|log out|sign out|update|deploy|enable|disable|rotate|revoke|approve|publish)\b/i;
const controlSelector =
	"volterra-table-pager .pager-buttons > button.pager-btn,datatable-pager a[title],vsui-pagination a[title],a[href],button,[role=link],[role=button],[role=tab],[role=treeitem],[role=menuitem],summary,[aria-expanded],[aria-haspopup],[rel~=next],vsui-overlay [role=option]";
const botCoverageRoute =
	/^\/web\/workspaces\/bot-defense\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/report\/protection-coverage-report$/;
const protectedApplicationCollection = "/api/shape/bot/namespaces/{namespace}/protected_applications";
const botCoverageReadiness = "bot-report-inventory-and-panel";
const botCoverageReportPaths = [
	"/reporting/endpoint/categories",
	"/v2/reporting/traffic/malicious/overview/actions",
	"/reporting/endpoints",
	"/v1/reporting/forensic/fields",
	"/reporting/endpoint/list",
	"/v3/reporting/traffic/overview",
	"/v2/reporting/endpoint/summary",
];
const httpMonitorCollection = "/api/observability/synthetic_monitor/namespaces/{namespace}/v1_http_monitors";
const systemBotManagementBreadcrumbs = new Map([
	["/mobile/mobile-base-configurations", "Mobile Base Configurations"],
	["/mobile/mobile-sdk-integrator", "Mobile Sdk Integrator"],
	["/mobile/mobile-sdk-self-serve", "Mobile SDKs"],
	["/mobile/mobile-sdks", "Mobile SDKs"],
	["/reports/bot_detection_rule_updates", "Bot Detection Rule Updates"],
	["/reports/report_management", "Reports Management"],
	["/reports/report_history", "Reports History"],
]);
const scopedDefaultViews = [
	{
		path: "/web/workspaces/client-side-defense/namespaces/{ns}/manage/configuration",
		namespaces: ["shared", "system"],
		breadcrumbs: ["Client-Side Defense", "Configuration"],
		boundary: "csdDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/client-side-defense/namespaces/{ns}/manage/reports",
		namespaces: ["shared", "system"],
		breadcrumbs: ["Client-Side Defense", "Reports"],
		boundary: "csdDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/client-side-defense/namespaces/{ns}/notifications/alerts",
		namespaces: ["shared", "system"],
		breadcrumbs: ["Client-Side Defense", "Alerts"],
		refusedReads: [alertsHistoryAggregationPath("", "default")],
		optionalRefusals: true,
		boundary: "csdDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/client-side-defense/namespaces/{ns}/notifications/audit_logs",
		namespaces: ["shared", "system"],
		breadcrumbs: ["Client-Side Defense", "Audit Logs"],
		refusedReads: auditLogQueryPaths("", "default"),
		boundary: "csdDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/client-side-defense/namespaces/{ns}/workspace-info/about",
		namespaces: ["shared", "system"],
		breadcrumbs: ["Client-Side Defense", "About"],
		heading: "Client-Side Defense",
		boundary: "csdDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/content-delivery-network/namespaces/{ns}/notifications/alerts",
		namespaces: ["shared", "system"],
		breadcrumbs: ["Alerts"],
		heading: "Content Delivery Network",
		refusedReads: [alertsHistoryAggregationPath("", "default")],
		optionalRefusals: true,
		boundary: "cdnDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/content-delivery-network/namespaces/{ns}/notifications/audit_logs",
		namespaces: ["shared", "system"],
		breadcrumbs: ["Audit Logs"],
		heading: "Content Delivery Network",
		refusedReads: auditLogQueryPaths("", "default"),
		boundary: "cdnDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/content-delivery-network/namespaces/{ns}/workspace-info/about",
		namespaces: ["shared", "system"],
		breadcrumbs: ["About"],
		heading: "Content Delivery Network",
		boundary: "cdnDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/content-delivery-network/namespaces/{ns}/manage/alert_config/active_alert_policies",
		namespaces: ["shared", "system"],
		breadcrumbs: ["Active Alert Policies"],
		heading: "Content Delivery Network",
		boundary: "cdnDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/content-delivery-network/namespaces/{ns}/manage/alert_config/alert_policies",
		namespaces: ["shared", "system"],
		breadcrumbs: ["Alert Policies"],
		heading: "Content Delivery Network",
		boundary: "cdnDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/content-delivery-network/namespaces/{ns}/manage/alert_config/alert_receivers",
		namespaces: ["shared", "system"],
		breadcrumbs: ["Alert Receivers"],
		heading: "Content Delivery Network",
		boundary: "cdnDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/content-delivery-network/namespaces/{ns}/manage/cdn_cache_rule",
		namespaces: ["shared", "system"],
		breadcrumbs: ["CDN Cache Rules"],
		heading: "Content Delivery Network",
		boundary: "cdnDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/content-delivery-network/namespaces/{ns}/manage/cdn_enabled_http_lbs",
		namespaces: ["shared", "system"],
		breadcrumbs: ["CDN Enabled HTTP LBs"],
		heading: "Content Delivery Network",
		boundary: "cdnDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/content-delivery-network/namespaces/{ns}/manage/distributions",
		namespaces: ["shared", "system"],
		breadcrumbs: ["CDN Distributions"],
		heading: "Content Delivery Network",
		boundary: "cdnDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/bot-defense/namespaces/{ns}/manage/saved_filters",
		namespaces: ["system"],
		breadcrumbs: ["Saved Filters"],
		heading: "Bot and Risk Management",
		refusedReads: ["/api/config/namespaces/default/filter_sets/find"],
		boundary: "botDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/bot-defense/namespaces/{ns}/overview/insights",
		landing: "/web/workspaces/bot-defense/namespaces/default/overview/monitor",
		namespaces: ["system"],
		breadcrumbs: ["Monitor"],
		heading: "Bot and Risk Management",
		boundary: "botDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/bot-defense/namespaces/{ns}/report/known-bot-report",
		namespaces: ["system"],
		breadcrumbs: ["Known Bot Report"],
		heading: "Bot and Risk Management",
		boundary: "botDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/bot-defense/namespaces/{ns}/report/peer-comparison",
		namespaces: ["system"],
		breadcrumbs: ["Peer Comparison"],
		heading: "Bot and Risk Management",
		refusedReads: ["/api/shape/bot/namespaces/default/v2/reporting/peers/check"],
		boundary: "botDefaultNamespaceBoundary",
	},
	{
		path: "/web/workspaces/bot-defense/namespaces/{ns}/report/protection-coverage-report",
		namespaces: ["system"],
		breadcrumbs: ["Protection Coverage Report"],
		heading: "Bot and Risk Management",
		refusedReads: ["/api/shape/bot/namespaces/default/reporting/endpoint/categories"],
		boundary: "botDefaultNamespaceBoundary",
	},
] satisfies {
	path: string;
	landing?: string;
	namespaces: string[];
	breadcrumbs: string[];
	heading?: string;
	refusedReads?: readonly string[];
	optionalRefusals?: boolean;
	boundary: "csdDefaultNamespaceBoundary" | "botDefaultNamespaceBoundary" | "cdnDefaultNamespaceBoundary";
}[];
const botDeploymentStatusRoute =
	/^\/web\/workspaces\/bot-defense\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/manage\/bot-policies\/bot-deployment-status$/;
const dataReceiversPath = "/web/workspaces/data-intelligence/manage/data_delivery";
const dataReceiversCollection = /^\/api\/data-intelligence\/namespaces\/[a-z0-9][a-z0-9-]{0,62}\/receivers$/;

const botDeploymentStatusHeaders = [
	"Date",
	"Bot Infrastructure",
	"Policies / Rule",
	"Traffic Channel",
	"Status",
	"Modified By",
	"Note",
	"Actions",
];
const controlLimit = 40;
const requestLogLimit = 2000;
const pageLimit = 12;
export const maxSurveyPages = 1024;
type HitPoint = { x: number; y: number };
type ControlPoint = HitPoint & { control: Control };
type RefusalToast = { ids: number[]; close?: HitPoint & { id: number } };
type ToastRecovery = {
	action: string;
	phase: "readiness" | "control";
	dismissAttempts: number;
	verifiedDismissals: number;
	remaining: number;
	cleared: boolean;
};
type BlockedControl = {
	blocked: "missing" | "ambiguous" | "changed-action" | "occluded" | "survey-refusal-toast";
	refusalToast?: RefusalToast;
	dismissToast?: HitPoint;
	widerViewport?: { width: number; height: number };
};
type ObservedControl = Omit<Control, "href" | "action" | "open" | "panelVisible" | "panel" | "notificationToggle"> & {
	destination?: string;
};
type Branch = { control: Control; key: string }[];
export type SurveyProgress = {
	pending: Branch[];
	done: string[];
	controls: ObservedControl[];
	responseGaps?: string[];
};
type Readiness = {
	action: string;
	signal: string;
	elapsedMs: number;
	settled: boolean;
	pendingRequests: string[];
	observed?: Pick<Structure, "headings" | "breadcrumbs" | "tableHeaders" | "loading">;
	controlState?: { found: boolean; selected: boolean; panelVisible: boolean; panelDeclared: boolean };
	blockedControl?: BlockedControl["blocked"];
};
type ResponseEvidence = {
	action: string;
	category: string;
	outcome: "inspected" | "truncated" | "stream-failed" | "parse-failed";
	references?: Awaited<ReturnType<typeof collectConsoleResponseReferences>>["references"];
};

// These globals exist only inside Chrome's isolated execution world.
interface BrowserParent {
	querySelector(selector: string): BrowserElement | null;
	querySelectorAll(selector: string): ArrayLike<BrowserElement>;
}

interface BrowserElement extends BrowserParent {
	tagName: string;
	innerText?: string;
	textContent: string | null;
	href?: string;
	value?: string;
	labels?: ArrayLike<BrowserElement>;
	parentElement: BrowserElement | null;
	previousElementSibling: BrowserElement | null;
	getAttribute(name: string): string | null;
	getClientRects(): { length: number };
	matches(selector: string): boolean;
	closest(selector: string): BrowserElement | null;
	scrollIntoView(options: { block: string; inline: string }): void;
	getBoundingClientRect(): { left: number; top: number; width: number; height: number };
	contains(element: BrowserElement | null): boolean;
}

declare const document: BrowserParent & {
	title: string;
	readyState: string;
	activeElement: BrowserElement | null;
	getElementById(id: string): BrowserElement | null;
	elementFromPoint(x: number, y: number): BrowserElement | null;
};
declare const location: { origin: string };
declare const innerWidth: number;
declare const innerHeight: number;
declare function getComputedStyle(element: BrowserElement): { visibility: string };

function controlIdentity(control: Control): string {
	const half = control.label.slice(0, Math.floor(control.label.length / 2));
	const label = control.label === `${half} ${half}` ? half : control.label;
	// The notification badge displays a changing unread count.
	return JSON.stringify([control.role, control.notificationToggle ? null : label, control.hierarchy, control.href]);
}

function locateControl(controls: Control[], wanted: Control, identity: typeof controlIdentity): Control | undefined {
	const matches = controls.filter(control => identity(control) === identity(wanted));
	const exact = matches.filter(control => control.selector === wanted.selector && control.panel === wanted.panel);
	return exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : undefined;
}

function inspectDocument(
	selector: string,
	subject: Subject | undefined,
	workspaceLabels: string[],
	filterValue: string,
	distributedAppsMarker: string | undefined,
	linkMonitoringTabs: boolean,
	click: Control | undefined,
	identify: typeof controlIdentity,
	locate: typeof locateControl,
): Structure | BlockedControl | ControlPoint {
	const label = (element: BrowserElement) =>
		(element.getAttribute("aria-label") || element.textContent?.trim() || element.getAttribute("title") || "")
			.trim()
			.replace(/\s+/g, " ")
			.slice(0, 180);
	const visible = (element: BrowserElement) =>
		element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
	const labels = (query: string, root: BrowserParent = document) =>
		Array.from(root.querySelectorAll(query)).filter(visible).map(label).filter(Boolean).slice(0, 40);
	const stableSelector = (element: BrowserElement) => {
		for (const key of ["data-testid", "name", "id"]) {
			const value = element.getAttribute(key);
			if (value && /^[a-zA-Z][\w.-]{0,79}$/.test(value)) return `[${key}="${value}"]`;
		}
		return undefined;
	};
	const dialog = Array.from(document.querySelectorAll('[role="dialog"],dialog[open]')).filter(visible).at(-1);
	const notificationsOpen = Array.from(document.querySelectorAll('vsui-side-modeless[role="dialog"]')).some(
		layer => visible(layer) && Boolean(layer.querySelector("ui-collapsible-notification-component")),
	);
	const notificationDropdowns = Array.from(document.querySelectorAll("vs-stellar-alerts-dropdown")).filter(visible);
	const notificationControlUnavailable =
		notificationDropdowns.length === 1 &&
		!Array.from(
			notificationDropdowns[0]!.querySelectorAll("button,[role=button],[aria-expanded],[aria-haspopup]"),
		).some(visible);
	const pageRanges = Array.from(document.querySelectorAll("volterra-table-pager")).filter(visible);
	const caption =
		pageRanges.length === 1
			? pageRanges[0]?.closest("datatable-footer,footer")?.querySelector(".pager-caption")
			: undefined;
	const numbers = (caption?.textContent?.match(/\d+(?:[,.]\d{3})*/g) ?? []).map(value =>
		Number(value.replace(/[,.]/g, "")),
	);
	const [first, last, total] = numbers;
	const pageRange =
		numbers.length === 3 && first && last && total && first <= last && last <= total
			? { first, last, total }
			: undefined;
	const candidates = Array.from(document.querySelectorAll(selector)).flatMap(element => {
		if (subject && dialog && !dialog.contains(element)) return [];
		if (!visible(element) || element.matches(':disabled,[aria-disabled="true"],[type="submit"]')) return [];
		const pager = element.closest("datatable-pager,vsui-pagination,volterra-table-pager");
		if (pager && element.closest('.disabled,[aria-disabled="true"]')) return [];
		if (element.closest('[hidden],[inert],[aria-hidden="true"]')) return [];
		const consoleNext =
			element.matches("volterra-table-pager .pager-buttons > button.pager-btn") &&
			Boolean(element.querySelector("i.vsi-angle-right_s"));
		const notificationDropdown = Boolean(element.closest("vs-stellar-alerts-dropdown"));
		const notificationButton = notificationDropdown && element.matches("button[aria-expanded][aria-haspopup]");
		const text = consoleNext ? "Next page" : label(element) || (notificationButton ? "Notifications" : "");
		if (!text) return [];
		const role = element.getAttribute("role") || element.tagName.toLowerCase();
		const nav = element.closest('nav,aside,[role="navigation"],[role="menu"],[role="tree"]');
		const panel = element.getAttribute("aria-controls") || undefined;
		const linkedPanel = panel ? document.getElementById(panel) : undefined;
		const details = element.tagName === "SUMMARY" ? element.closest("details") : undefined;
		const open = element.getAttribute("aria-expanded") === "true" || Boolean(details?.matches("[open]"));
		const next = /^(?:next|next page|go to next page)$/i.test(text);
		const popup = element.getAttribute("aria-haspopup");
		const panelVisible = Boolean(
			(linkedPanel && visible(linkedPanel)) ||
				details?.matches("[open]") ||
				(role === "tab" &&
					element.getAttribute("id") &&
					Array.from(document.querySelectorAll('[role="tabpanel"][aria-labelledby]')).some(
						panel =>
							visible(panel) &&
							panel.getAttribute("aria-labelledby")?.split(/\s+/).includes(element.getAttribute("id")!),
					)),
		);
		let action: Control["action"];
		if (next && (pager || element.matches("[rel~=next]") || /paginat/i.test(nav?.getAttribute("aria-label") || ""))) {
			action = "page";
		} else if (role === "tab" && element.getAttribute("aria-selected") === "false") {
			action = "select";
		} else if (
			(notificationButton || nav || popup === "menu" || (panel && linkedPanel) || details) &&
			!open &&
			!panelVisible &&
			(element.getAttribute("aria-expanded") === "false" || details)
		) {
			action = "expand";
		} else if (nav && !open && !panelVisible && !panel && (popup === "menu" || popup === "true")) {
			action = "hover";
		}
		const linked =
			element.tagName === "A"
				? element.href
				: linkMonitoringTabs && role === "tab"
					? element.closest("a[href]")?.href
					: undefined;
		const href = linked?.startsWith(`${location.origin}/`) ? linked.slice(location.origin.length) : linked;
		const hierarchy: string[] = [];
		for (let parent = element.parentElement; parent && hierarchy.length < 6; parent = parent.parentElement) {
			const labelledBy = parent.getAttribute("aria-labelledby");
			const namedBy = labelledBy ? document.getElementById(labelledBy) : undefined;
			const name = parent.getAttribute("aria-label") || (namedBy ? label(namedBy) : "");
			if (name) hierarchy.unshift(name.trim().slice(0, 180));
		}
		const widget = role === "tab" ? element.closest("udd-widget") : null;
		if (widget) {
			const headings = Array.from(widget.querySelectorAll(".widget-header-layout h3"))
				.filter(heading => heading.closest("udd-widget") === widget && visible(heading))
				.map(label)
				.filter(Boolean);
			if (headings.length === 1) hierarchy.push(headings[0]!);
		}
		const control: Control = {
			role,
			label: text,
			hierarchy,
			href,
			...(linkMonitoringTabs && role === "button" && text === "Support" && element === document.activeElement
				? { focused: true as const }
				: {}),
			selector: stableSelector(element),
			action,
			...(action === "expand" && notificationDropdown ? { notificationToggle: true as const } : {}),
			panel,
			open,
			panelVisible,
			selected: element.matches('[aria-selected="true"],[aria-expanded="true"],[aria-current="page"]'),
		};
		return [{ element, control }];
	});
	const point = (candidate: BrowserElement, onMiss?: (hit: BrowserElement | null) => void): HitPoint | undefined => {
		const rect = candidate.getBoundingClientRect();
		const left = Math.max(0, rect.left);
		const right = Math.min(innerWidth, rect.left + rect.width);
		const top = Math.max(0, rect.top);
		const bottom = Math.min(innerHeight, rect.top + rect.height);
		if (right <= left || bottom <= top) return undefined;
		for (const vertical of [0.5, 0.25, 0.75]) {
			for (const horizontal of [0.5, 0.25, 0.75]) {
				const x = left + (right - left) * horizontal;
				const y = top + (bottom - top) * vertical;
				const hit = document.elementFromPoint(x, y);
				if (candidate.contains(hit)) return { x, y };
				onMiss?.(hit);
			}
		}
		return undefined;
	};
	const toastClose = (toast: BrowserElement) => {
		const buttons = Array.from(toast.querySelectorAll("button.close-notification")).filter(
			button =>
				button.closest("vsui-toast-notification") === toast &&
				visible(button) &&
				!button.closest('[hidden],[inert],[aria-hidden="true"]') &&
				!button.matches(':disabled,[aria-disabled="true"],[type="submit"]') &&
				(button.getAttribute("type") === "button" || !button.closest("form")) &&
				button.querySelector(".close-notification-icon.vsi-close_xs"),
		);
		return buttons.length === 1 ? point(buttons[0]!) : undefined;
	};
	const refusals = Array.from(
		document.querySelectorAll("vs-stellar-error-notification vsui-toast-notification"),
	).filter(toast => {
		if (!visible(toast) || toast.closest('[hidden],[inert],[aria-hidden="true"]')) return false;
		// biome-ignore lint/performance/useDomNodeTextContent: Rendered line breaks separate the status and message.
		const text = (toast.innerText ?? toast.textContent ?? "").replace(/\s+/g, " ");
		return /\b405 Method Not Allowed\b/i.test(text) && text.includes("Console survey request method refused.");
	});
	let refusalToast: RefusalToast | undefined;
	if (refusals.length) {
		// This world is isolated from page JavaScript. Keep identities local to it.
		const world = globalThis as typeof globalThis & {
			surveyToastIdentity?: { ids: WeakMap<BrowserElement, number>; next: number };
		};
		world.surveyToastIdentity ??= { ids: new WeakMap(), next: 0 };
		const identity = world.surveyToastIdentity;
		const ids = refusals.map(toast => {
			const id = identity.ids.get(toast) ?? ++identity.next;
			identity.ids.set(toast, id);
			return id;
		});
		const close = refusals
			.flatMap((toast, index) => {
				const hit = toast.closest(".ng-animating") ? undefined : toastClose(toast);
				return hit ? [{ ...hit, id: ids[index]! }] : [];
			})
			.at(0);
		refusalToast = { ids, close };
	}
	if (click) {
		if (refusalToast) return { blocked: "survey-refusal-toast", refusalToast };
		const controls = candidates.map(({ control }) => control);
		const control = locate(controls, click, identify);
		if (!control)
			return {
				blocked: controls.some(candidate => identify(candidate) === identify(click)) ? "ambiguous" : "missing",
			};
		if (control.action !== click.action) return { blocked: "changed-action" };
		const element = candidates[controls.indexOf(control)]!.element;
		element.scrollIntoView({ block: "nearest", inline: "nearest" });
		let blockingToast: BrowserElement | undefined;
		const findPoint = () =>
			point(element, hit => {
				if (control.action === "page") blockingToast ??= hit?.closest("vsui-toast-notification") ?? undefined;
			});
		const visiblePoint = findPoint();
		if (visiblePoint) return { ...visiblePoint, control };
		if (control.action !== "hover") {
			element.scrollIntoView({ block: "center", inline: "nearest" });
			blockingToast = undefined;
			const centeredPoint = findPoint();
			if (centeredPoint) return { ...centeredPoint, control };
		}
		// Some tab strips need more space before their controls are reachable.
		const bounds = element.getBoundingClientRect();
		const rightEdge = bounds.left + bounds.width;
		const wideWidth = 1920;
		const widerViewport =
			!blockingToast && rightEdge > 0 && rightEdge <= wideWidth && innerWidth < wideWidth
				? { width: wideWidth, height: innerHeight }
				: undefined;
		// Only the close button on the toast covering this pager is eligible.
		return { blocked: "occluded", dismissToast: blockingToast && toastClose(blockingToast), widerViewport };
	}
	const controls = candidates.map(({ control }) => control);
	const mainElement = document.querySelector("main,[role=main]");
	const main = mainElement ?? document;
	const fields = Array.from(main.querySelectorAll("input,textarea,select,[role=combobox]"))
		.filter(visible)
		.slice(0, 120);
	const subjectScope = dialog ?? main;
	const subjectFields = Array.from(subjectScope.querySelectorAll("input,dd,[data-field-value]")).filter(visible);
	const fieldValues = (key: RegExp) =>
		subjectFields.flatMap(element => {
			const field = element.labels?.[0] ?? element.previousElementSibling;
			if (!field || !key.test(label(field))) return [];
			const value = element.tagName === "INPUT" ? element.value?.trim() : label(element);
			return value ? [value] : [];
		});
	const namespaceValues = fieldValues(/^(?:object )?namespace$/i);
	const nameValues = fieldValues(/^(?:object )?name$/i);
	const kindValues = fieldValues(/^(?:object )?(?:kind|type)$/i);
	// The object editor portal renders the visible dialog outside its host element.
	const drawer = subject && document.querySelector("vs-stellar-object-editor-overlay") && dialog;
	let readOnlyDrawerSubject = false;
	let drawerFormVisible = false;
	if (subject && drawer && visible(drawer)) {
		const want = new Set([subject.name, "View", "Form", "JSON"]);
		const exact = new Set<string>();
		for (const element of Array.from(drawer.querySelectorAll("*"))) {
			const value = element.matches("input[readonly],input:disabled")
				? element.value?.trim()
				: element.textContent?.trim();
			if (!value || !want.has(value) || !visible(element)) continue;
			if (
				value !== subject.name ||
				element.matches(
					"input[readonly],input:disabled,[data-field-value],h1,h2,h3,[role=heading],.label-object.active .label-object__header-name",
				)
			)
				exact.add(value);
		}
		drawerFormVisible = exact.has("Form") && exact.has("JSON");
		// The exact documented GET binds the namespace and resource kind when
		// the visible dialog renders only the name.
		readOnlyDrawerSubject =
			exact.has("View") &&
			drawerFormVisible &&
			exact.has(subject.name) &&
			(!namespaceValues.length || namespaceValues.every(value => value === subject.namespace));
	}

	let tableState = 0;
	for (const row of Array.from(main.querySelectorAll("tbody tr,[role=row]")).filter(visible).slice(0, 100)) {
		for (const char of label(row)) tableState = (Math.imul(31, tableState) + char.charCodeAt(0)) | 0;
	}
	let homeWorkspaceSection: string[] | undefined;
	if (workspaceLabels?.length) {
		const section = "your workspaces";
		const desired = new Set([section, ...workspaceLabels.map(label => label.toLowerCase())]);
		const visibleLabels = new Set<string>();
		for (const element of Array.from(document.querySelectorAll("body *"))) {
			const text = element.textContent?.trim().toLowerCase() ?? "";
			if (desired.has(text) && visible(element)) visibleLabels.add(text);
		}
		if (visibleLabels.has(section)) {
			homeWorkspaceSection = workspaceLabels.filter(label => visibleLabels.has(label.toLowerCase()));
		}
	}

	const maliciousUsers = document.querySelector("volterra-app-and-apis-malicious-users");
	const maliciousUsersBox = maliciousUsers?.getBoundingClientRect();
	const maliciousUsersVisible = Boolean(
		maliciousUsers &&
			visible(maliciousUsers) &&
			maliciousUsersBox &&
			maliciousUsersBox.width > 0 &&
			maliciousUsersBox.height > 0,
	);
	const tableHeaders = labels("th,[role=columnheader]", main);
	return {
		title: document.title.trim().slice(0, 180),
		headings: labels("h1,h2,h3,[role=heading]", main),
		breadcrumbs: labels(
			'[aria-label*="breadcrumb" i] a,[aria-label*="breadcrumb" i] [aria-current],.breadcrumb-item,vsui-breadcrumbs .breadcrumb-item-title',
		),
		tableHeaders,
		maliciousUsersVisible,
		httpMonitorEmptyState: Array.from(document.querySelectorAll("vs-stellar-no-data-page")).some(
			panel => visible(panel) && labels("*", panel).includes("No HTTP Monitors added yet"),
		),
		botPolicyTableVisible: Array.from(
			document.querySelectorAll("volterra-bot-defense-bot-policies volterra-common-bot-policy-table-wrapper"),
		).some(visible),
		botDetectionRulesVisible: Array.from(
			document.querySelectorAll("volterra-bot-defense-bot-policies volterra-bot-detection-rules"),
		).some(visible),
		botCoverageNoApplications: Array.from(
			document.querySelectorAll(
				"vs-stellar-bot-defense-protection-coverage-report volterra-bot-defense-no-applications",
			),
		).some(visible),
		fields: fields
			.map(element => ({
				label: element.getAttribute("aria-label") || (element.labels?.[0] ? label(element.labels[0]) : ""),
				type: element.getAttribute("type") || element.getAttribute("role") || element.tagName.toLowerCase(),
				constraints: Object.fromEntries(
					["min", "max", "minlength", "maxlength", "pattern", "step", "multiple"]
						.map(name => [name, element.getAttribute(name)])
						.filter(([, value]) => value !== null),
				),
				required: element.matches('[required],[aria-required="true"]'),
				selector: stableSelector(element),
			}))
			.filter(field => field.label),
		controls,
		subjectVerified: Boolean(
			subject &&
				nameValues.length &&
				nameValues.every(value => value === subject.name) &&
				namespaceValues.length &&
				namespaceValues.every(value => value === subject.namespace) &&
				kindValues.length &&
				kindValues.every(value => value === subject.kind),
		),
		readOnlyDrawerSubject,
		drawerFormVisible,
		cdnPerformanceLoadBalancerVisible: Array.from(main.querySelectorAll("vs-cdn-performance-loadbalancer")).some(
			visible,
		),
		filterRestored: labels('[role="status"],[data-testid*="chip"],.mat-chip,.filter-chip', main).some(text =>
			text.includes(filterValue),
		),
		homeWorkspaceSection,
		tableState,
		pageRange,
		notificationsOpen,
		notificationControlUnavailable,
		...(refusalToast ? { refusalToast } : {}),
		siteMapVisible: Array.from(
			document.querySelectorAll("vs-stellar-site-map vs-stellar-graph-container vscv-simple-map"),
		).some(visible),
		...(distributedAppsMarker
			? { distributedAppsViewVisible: Array.from(document.querySelectorAll(distributedAppsMarker)).some(visible) }
			: {}),
		auditLogsVisible: ["ves-audit-log ves-audit-logs-nav", "ves-audit-log ves-audit-log-table"].every(selector =>
			Array.from(document.querySelectorAll(selector)).some(visible),
		),
		auditFilterRestored: labels("ves-audit-log vsui-tag.vsui-label-selection__tag-value .tag-content").includes(
			filterValue,
		),
		accessLogsVisible:
			tableHeaders.length > 0 &&
			["ves-access-logs-nav", "ves-logs-agg", "ves-logs-filter", "volterra-table ngx-datatable"].every(selector =>
				Array.from(main.querySelectorAll(selector)).some(visible),
			),
		tcpAlertsVisible: Array.from(main.querySelectorAll("vs-stellar-vhost-alerts vs-stellar-node-alerts-table")).some(
			visible,
		),
		tcpDashboardVisible: Array.from(
			main.querySelectorAll("vs-stellar-vhost-dashboard f5xc-customizable-dashboard"),
		).some(visible),
		vsuiListboxCount: Array.from(document.querySelectorAll('vsui-overlay [role="listbox"]')).filter(
			listbox => visible(listbox) && !listbox.closest('[hidden],[inert],[aria-hidden="true"]'),
		).length,
		loading:
			document.readyState === "loading" ||
			mainElement?.getAttribute("aria-busy") === "true" ||
			Array.from(main.querySelectorAll('[aria-busy="true"],[role="progressbar"]:not([aria-valuenow])')).some(
				visible,
			),
	};
}

function comparable(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

let documentedObjectReads: Promise<Map<string, Set<string>>> | undefined;

function cdnRequestsObjectRead(target: Target): string | undefined {
	const subject = target.subject;
	if (subject?.kind !== "http_loadbalancer") return;
	const requests = `/web/workspaces/content-delivery-network/namespaces/${subject.namespace}/monitoring/performance/http/ves-io-http-loadbalancer-${subject.name}/requests`;
	if (target.path !== requests) return;
	return `${target.prefix}/api/config/namespaces/${subject.namespace}/http_loadbalancers/${subject.name}`;
}

async function subjectReads(target: Target): Promise<Set<string>> {
	const subject = target.subject;
	const cdnRequests = cdnRequestsObjectRead(target);
	if (cdnRequests) return new Set([cdnRequests]);
	if (!subject?.kind || !target.path.includes("(overlay:object-editor;mode=view;")) return new Set();
	documentedObjectReads ??= import("../../internal-urls/api-spec-index.generated").then(({ API_SPEC_DATA }) => {
		const reads = new Map<string, Set<string>>();
		for (const api of Object.values(API_SPEC_DATA) as OpenAPISpec[]) {
			for (const [path, operations] of Object.entries(api.paths)) {
				const kind = /^ves\.io\.schema\.(?:[\w]+\.)*([\w]+)\.(?:API|CustomAPI)\.Get$/.exec(
					operations.get?.operationId ?? "",
				)?.[1];
				if (!kind) continue;
				const namedConfigRead = /^\/api\/(?:config|web)\/namespaces\/\{namespace\}\/[\w.-]+\/\{name\}$/.test(path);
				const scopedDrawerRead =
					(kind === "protected_application" &&
						path === "/api/shape/bot/namespaces/{namespace}/protected_applications/{name}") ||
					(kind === "bot_endpoint_policy" &&
						path === "/api/shape/bot/namespaces/{namespace}/bot_endpoint_policys/{name}") ||
					(kind === "report_config" && path === "/api/report/namespaces/{namespace}/report_configs/{name}");
				if (!namedConfigRead && !scopedDrawerRead) continue;
				const paths = reads.get(kind) ?? new Set<string>();
				paths.add(path);
				reads.set(kind, paths);
			}
		}
		return reads;
	});
	const allowed = (await documentedObjectReads).get(subject.kind);
	return new Set(
		[...(allowed ?? [])].map(
			path =>
				target.prefix + path.replace("{namespace}", () => subject.namespace).replace("{name}", () => subject.name),
		),
	);
}

const routedDdosWorkspace = "/web/workspaces/ddos-and-transit-services";
const routedDdosVisibility = routedDdosWorkspace + "/infraprotect/visibility";
const routedDdosVisibilityLanding = routedDdosVisibility + "/dashboard";
const routedDdosManagement = new Map<string, readonly string[]>([
	["firewall_rules/infraprotect_firewall_rule", ["Firewall Rules", "Firewall Rules"]],
	["firewall_rules/infraprotect_firewall_rule_group", ["Firewall Rules", "Firewall Rule Groups"]],
	["firewall_rules/infraprotect_firewall_ruleset", ["Firewall Rules", "Firewall Rulesets"]],
	["infraprotect_asn", ["ASNs"]],
	["infraprotect_asn_prefix", ["Prefixes"]],
	["infraprotect_deny_list_rule", ["Deny List Rules"]],
	["infraprotect_route_advertisement", ["Route Advertisement"]],
	["infraprotect_tunnel", ["Tunnels"]],
]);

function routedDdosDestination(path: string) {
	if (path === routedDdosVisibility || path === routedDdosVisibilityLanding) {
		return {
			landing: routedDdosVisibilityLanding,
			breadcrumbs: ["Routed DDoS", "DDoS Protection", "Visibility"],
			headings: ["Routed DDoS", "Traffic by Network", "Traffic by Application", "Traffic by Zone"],
		};
	}
	const manage = routedDdosWorkspace + "/manage/";
	if (!path.startsWith(manage)) return undefined;
	const breadcrumb = routedDdosManagement.get(path.slice(manage.length));
	if (breadcrumb)
		return { landing: path, breadcrumbs: ["Routed DDoS", "Manage", ...breadcrumb], headings: ["Routed DDoS"] };
}

function hasMarker(
	structure: Structure,
	template: string,
	target: Target,
	exactObjectRead: boolean,
	siteMapReadsComplete?: boolean,
): boolean {
	if (structure.loading) return false;
	if (template === target.template && target.subject) {
		if (target.path.includes("(overlay:object-editor;mode=view;"))
			return exactObjectRead && (structure.subjectVerified || structure.readOnlyDrawerSubject);
		return structure.subjectVerified;
	}
	if (template === target.template && siteMapReadsComplete !== undefined) {
		return siteMapReadsComplete && structure.siteMapVisible;
	}
	if (template === HOME) return Boolean(structure.homeWorkspaceSection?.length);
	const tail = template.split(/[;(]/, 1)[0]!.split("/").filter(Boolean).at(-1);
	const expected = [...target.catalog.labels(template, target.mode), tail ?? ""]
		.map(comparable)
		.filter(value => value.length > 2);
	const markers = [...structure.headings, ...structure.breadcrumbs.slice(-1)].map(comparable);
	const pageReady = expected.some(value =>
		markers.some(
			marker =>
				marker === value ||
				marker.startsWith(`${value} `) ||
				marker.replaceAll(" ", "") === value.replaceAll(" ", ""),
		),
	);
	if (!pageReady) return false;
	const duration = /;dateTime=(3600|604800)(?:;|$)/.exec(template)?.[1];
	if (duration) {
		const range = duration === "3600" ? /^(?:last )?1 hour$/i : /^(?:last )?7 days$/i;
		if (!structure.controls.some(control => range.test(control.label))) return false;
	}
	if (
		template.includes(";events=securityEvents") &&
		!structure.controls.some(control => control.selected && comparable(control.label) === "security events")
	)
		return false;
	return !template.includes(";logsFilter=") || structure.filterRestored;
}

function isAllMonitorsTab(control: Control): boolean {
	return control.role === "tab" && /^All Monitors(?: All Monitors)?$/i.test(control.label);
}

function routePath(href: string, target: Target): string | undefined {
	const origin = target.proxy.origin;
	const absolute = href.startsWith("/") && !href.startsWith("//") ? origin + href : href;
	const url = consolePageLink(absolute, origin, target.prefix, "survey");
	return url ? withoutSurveyViewState(url.pathname.slice(target.prefix.length)) : undefined;
}

async function inspect(
	cdp: CDPSession,
	target: Target,
	click?: Control,
): Promise<Structure | BlockedControl | ControlPoint> {
	target.signal.throwIfAborted();
	const { frameTree } = await cdp.send("Page.getFrameTree");
	const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
		frameId: frameTree.frame.id,
		worldName: "xcsh-console-survey",
	});
	const workspaceLabels = target.catalog.workspaceLabels();
	const args = [
		controlSelector,
		target.subject ?? null,
		workspaceLabels,
		surveyFilterValue,
		distributedAppsSurvey(target.path, target.prefix)?.marker ?? null,
		target.subject?.kind === "http_loadbalancer" && Boolean(httpLoadBalancerSecurityView(target.path)),
		click ?? null,
	]
		.map(item => JSON.stringify(item))
		.join(",");
	const { result, exceptionDetails } = await cdp.send("Runtime.evaluate", {
		contextId: executionContextId,
		returnByValue: true,
		expression: `(${inspectDocument.toString()})(${args}, ${controlIdentity.toString()}, ${locateControl.toString()})`,
	});
	if (exceptionDetails || result.value === undefined) throw new Error("Chrome could not inspect the survey page.");
	return result.value as Structure | BlockedControl | ControlPoint;
}

function controlKey(control: Control): string {
	return JSON.stringify([
		control.role,
		control.notificationToggle ? null : control.label,
		control.hierarchy,
		control.selector,
		control.panel,
		control.href,
	]);
}

function sameControl(left: Control, right: Control): boolean {
	return controlKey(left) === controlKey(right);
}

function terminalView(current: Structure): "unavailable" | "access-denied" | undefined {
	for (const heading of current.headings.map(comparable)) {
		if (/^(?:(?:404 )?page not found|the page you requested doesn t exist)$/.test(heading)) return "unavailable";
		if (/^(?:403 )?(?:access denied|forbidden)$/.test(heading)) return "access-denied";
	}
	return undefined;
}

function actionSignal(choice: Control, before: Structure, after: Structure): boolean {
	const control = locateControl(after.controls, choice, controlIdentity);
	if (choice.action === "page")
		return (
			after.tableState !== before.tableState &&
			(!before.pageRange || Boolean(after.pageRange && after.pageRange.first > before.pageRange.first))
		);
	if (choice.action === "select") return Boolean(control?.selected && (!choice.panel || control.panelVisible));
	if (choice.notificationToggle) return !before.notificationsOpen && after.notificationsOpen;
	// The VSUI portal replaces the declared panel with a listbox that has another ID.
	if (
		choice.panel?.startsWith("vsui-overlay") &&
		control?.open &&
		before.vsuiListboxCount === 0 &&
		after.vsuiListboxCount === 1
	)
		return true;
	// A flyout's expanded attribute can flip before a portal renders its contents.
	const newChildren = after.controls.some(candidate => {
		const inGroup =
			choice.hierarchy.length > 0 && choice.hierarchy.every((label, index) => candidate.hierarchy[index] === label);
		const inMenu = candidate.role === "menuitem" || candidate.hierarchy.includes(choice.label);
		return (inGroup || inMenu) && !before.controls.some(prior => sameControl(prior, candidate));
	});
	return Boolean(control?.panelVisible || newChildren);
}

function isHeartbeat(path: string, prefix: string): boolean {
	return /^\/api\/web\/namespaces\/system\/(?:heartbeat|keepalive)\/?$/.test(path.slice(prefix.length));
}

const botPolicyCollections = {
	"endpoint-policy": "bot_endpoint_policys",
	"network-policy": "bot_network_policys",
	"allowlist-policy": "bot_allowlist_policys",
	"bot-detection-rule": "bot_detection_rules",
} as const;

function botPolicyScope(path: string, prefix: string) {
	const match =
		/^(\/web\/workspaces\/bot-defense\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/manage)\/(?:applications|bot-policies(?:\/(endpoint-policy|network-policy|allowlist-policy|bot-detection-rule))?)$/.exec(
			path,
		);
	if (!match) return undefined;
	const policy = (match[3] ?? "endpoint-policy") as keyof typeof botPolicyCollections;
	return {
		landing: `${match[1]}/bot-policies/${policy}`,
		read: `${prefix}/api/shape/bot/namespaces/${match[2]}/${botPolicyCollections[policy]}`,
		detection: policy === "bot-detection-rule",
	};
}

async function readScopedInventory(target: Target, namespace: string, collection: string) {
	const context = target.inventoryContext;
	if (!context) return;
	const reader = consoleInventoryRoutes().find(
		route =>
			route.scope.kind === "namespace" &&
			route.reader?.kind === "collection" &&
			route.reader.path === collection &&
			route.reader.modes.includes(target.mode),
	);
	if (!reader) return;
	const { client, tenant, tenantId } = context;
	const { signal } = target;
	try {
		const response = await client.readConsoleInventory(reader.id, namespace, signal);
		if (response.status === 429) return { status: 429, empty: false, retryAfter: response.retryAfter };
		if (response.status !== 200) return { status: response.status, empty: false };
		const { verified, incomplete } = scopedInventoryCollection(response, { namespace, tenant, tenantId }, signal);
		return {
			status: 200,
			empty: !incomplete && verified.length === 0,
			hasSubjects: !incomplete && verified.length > 0,
		};
	} catch {
		signal.throwIfAborted();
		return undefined;
	}
}

export function retryableSurveyStreamFailure(
	receipt: Pick<Awaited<ReturnType<typeof visitSurveyPage>>, "result" | "coverage" | "readiness" | "responses">,
	reopening = false,
): boolean {
	return (
		(reopening || receipt.coverage.interactions === "complete") &&
		["page-rendered", "subject-verified", "redirect", "unavailable"].includes(receipt.result.outcome) &&
		receipt.coverage.responses === "gap" &&
		receipt.readiness.length > 0 &&
		receipt.readiness.every(step => step.settled) &&
		receipt.responses.some(response => response.outcome === "stream-failed") &&
		receipt.responses.every(response => response.outcome === "stream-failed" || response.outcome === "inspected")
	);
}

const cdnCacheRulesPath = "/web/workspaces/distributed-apps/namespaces/default/manage/cdn_cache_rule";

const mcnDefaultManagePath = "/web/workspaces/multi-cloud-app-connect/namespaces/default/manage";
const mcnDiscoveryPath = `${mcnDefaultManagePath}/discovery`;
const mcnDiscoveryLanding = `${mcnDiscoveryPath}/k8s`;
const mcnDefaultViews = new Map([
	[`${mcnDefaultManagePath}/cdn_cache_rule`, { breadcrumb: "CDN Cache Rules", tab: undefined }],
	[mcnDiscoveryLanding, { breadcrumb: "Service Discoveries", tab: "K8s" }],
	[`${mcnDiscoveryPath}/cbip`, { breadcrumb: "Service Discoveries", tab: "BIG-IP" }],
	[`${mcnDiscoveryPath}/consul`, { breadcrumb: "Service Discoveries", tab: "Consul" }],
	[`${mcnDiscoveryPath}/third-party`, { breadcrumb: "Service Discoveries", tab: "Third-Party" }],
]);

export async function visitSurveyPage(target: Target) {
	const { page, proxy, prefix, path, template, catalog, signal } = target;

	const mcnLanding = path === mcnDiscoveryPath ? mcnDiscoveryLanding : path;
	const mcnDefaultView = mcnDefaultViews.get(mcnLanding);
	const objectReads = await subjectReads(target);
	const dataReceivers = path === dataReceiversPath && template === dataReceiversPath;
	const namespaceDetail = template === NAMESPACE_DETAIL_TEMPLATE && target.subject?.kind === "namespace";
	const namespaceNotFound = (route: string) => namespaceDetail && route === "/web/page_not_found";
	const casePath =
		template === SUPPORT_DETAIL_TEMPLATE && target.subject?.kind === "support_case"
			? supportDetailReadPath(target.mode, target.subject.name)
			: undefined;
	const supportRead = casePath ? prefix + casePath : undefined;
	const boundVirtualSite = target.subject?.kind === "virtual_site" ? virtualSiteView(path) : undefined;
	const virtualSite =
		boundVirtualSite?.name === target.subject?.name &&
		(boundVirtualSite?.namespace === target.subject?.namespace ||
			(boundVirtualSite?.namespace === "default" && target.subject?.namespace === "shared"))
			? boundVirtualSite
			: undefined;
	const virtualLanding = virtualSite && !virtualSite.subview ? virtualSite.base + "/site_map" : path;
	const virtualInventory = virtualSite
		? `${prefix}/api/config/namespaces/${virtualSite.namespace}/virtual_sites`
		: undefined;
	const routedDdos = routedDdosDestination(path);
	const siteNamespace = siteMapNamespace(path);
	const graphPaths = siteNamespace ? siteMapGraphPaths(prefix, siteNamespace) : undefined;
	const defaultSiteMap = "/web/workspaces/distributed-apps/namespaces/default/sites/site_map";
	const defaultGraphsOnRestrictedSiteMap =
		siteNamespace === "shared" || siteNamespace === "system" ? siteMapGraphPaths(prefix, "default") : undefined;
	const virtualGraph = virtualSite ? virtualSite.base + "/site_map" : undefined;
	const virtualGraphPaths = virtualSite ? siteMapGraphPaths(prefix, virtualSite.namespace) : undefined;
	const virtualMetrics = virtualSite ? virtualSiteMetricsPaths(prefix, virtualSite.namespace) : [];
	const virtualReads = virtualGraphPaths ? [...virtualGraphPaths, ...virtualMetrics] : undefined;
	const metricsSubview = virtualSite?.subview ?? "";
	const virtualMetricRead =
		virtualSite && isVirtualSiteMetricsView(metricsSubview)
			? virtualSiteMetricsPath(prefix, virtualSite.namespace, metricsSubview)
			: undefined;
	const distributedView = distributedAppsSurvey(path, prefix);
	const distributedGraphPaths = distributedView ? siteMapGraphPaths(prefix, "default") : undefined;
	const unavailableGraphPaths = new Set<string>();
	const accessLogPaths =
		path === ACCESS_LOG_REPORT && template === ACCESS_LOG_REPORT ? accessLogQueryPaths(prefix) : undefined;
	const waapScope = waapReportScope(path);
	const waapPaths = waapScope ? [...waapReportReads(prefix, waapScope).keys()] : undefined;
	const auditScope = auditLogSurveyScope(path);
	const auditPaths = auditScope ? auditSurveyReadPaths(prefix, auditScope) : undefined;
	const defaultBotAuditView =
		path === "/web/workspaces/bot-defense/namespaces/system/notifications/audit-logs"
			? path.replace("/system/", "/default/")
			: undefined;
	const defaultBotAuditReads = defaultBotAuditView ? auditLogQueryPaths(prefix, "default") : undefined;
	const configuredDefaultView = scopedDefaultViews.find(view =>
		view.namespaces.some(namespace => path === view.path.replace("{ns}", namespace)),
	);
	const csdList = csdNetworkList(path, prefix);
	const csdScope = csdSurveyScope(path);
	const csdFallbackScope = csdList
		? csdSurveyScope(path.replace(/\/(?:allow|mitigate)-list$/, "/all-domains"))
		: csdScope;
	const defaultCsdMonitoring =
		csdFallbackScope &&
		!csdFallbackScope.dashboard &&
		(csdFallbackScope.namespace === "shared" || csdFallbackScope.namespace === "system")
			? {
					landing: csdFallbackScope.landing.replace(
						`/namespaces/${csdFallbackScope.namespace}/`,
						"/namespaces/default/",
					),
					breadcrumbs: ["Client-Side Defense", csdFallbackScope.marker],
					heading: undefined,
					refusedReads: [csdSurveyReadPath("", { ...csdFallbackScope, namespace: "default" })],
					optionalRefusals: false,
					boundary: "csdDefaultNamespaceBoundary" as const,
				}
			: undefined;
	const defaultView = configuredDefaultView
		? {
				...configuredDefaultView,
				landing: configuredDefaultView.landing ?? configuredDefaultView.path.replace("{ns}", "default"),
			}
		: defaultCsdMonitoring;
	const defaultViewLanding = defaultView?.landing;
	const defaultViewReads = new Set(defaultView?.refusedReads?.map(read => prefix + read));
	const optionalDefaultViewRefusals = defaultView && "optionalRefusals" in defaultView && defaultView.optionalRefusals;
	const cdnRequestsScope = target.subject?.kind === "cdn_loadbalancer" ? cdnRequestsView(path) : undefined;
	const cdnRequestsPaths = cdnRequestsScope
		? [...cdnRequestsReads(prefix, cdnRequestsScope.namespace).keys()]
		: undefined;
	let cdnRequestsObjectVerified = false;
	const cdnNamespace = cdnPerformanceNamespace(path);
	const cdnRead = cdnNamespace ? cdnPerformanceReadPath(prefix, cdnNamespace) : undefined;
	const defaultCdnPerformance = "/web/workspaces/content-delivery-network/namespaces/default/monitoring/performance";
	const defaultCdnMetrics =
		cdnNamespace === "shared" || cdnNamespace === "system" ? cdnPerformanceReadPath(prefix, "default") : undefined;
	const billingRead = billingSummaryDuration(path) ? prefix + BILLING_USAGE_SUMMARY_READ : undefined;
	const billingDetailsRead = billingUsageRoute(path) ? prefix + BILLING_USAGE_DETAILS_READ : undefined;
	const billingPaths = billingRead
		? billingDetailsRead
			? [billingRead, billingDetailsRead]
			: [billingRead]
		: undefined;
	const billingOverview = path === BILLING_USAGE_OVERVIEW || path.startsWith(BILLING_USAGE_OVERVIEW + ";");
	const transitLanding = transitUsageLanding(path);
	const transitReads = transitLanding ? transitUsageReadPaths(prefix) : undefined;
	const alertsHistory = alertsHistoryScope(path);
	const historyPath = alertsHistory?.landing;
	const alertsAggregation = alertsHistory ? alertsHistoryAggregationPath(prefix, alertsHistory.namespace) : undefined;
	const dnsZoneLanding = dnsZoneMetricsLanding(path);
	const dnsView = dnsZoneLanding ?? (dnsPerformanceRoute(path) ? path : undefined);
	const dnsPaths = dnsView ? dnsPerformanceReadPaths(prefix, dnsView) : undefined;
	const dnsControlReads = dnsZoneLanding ? dnsPaths : dnsPaths ? dnsPerformanceReadPaths(prefix) : undefined;
	const securityView = target.subject?.kind === "http_loadbalancer" ? httpLoadBalancerSecurityView(path) : undefined;
	const monitoringReads = securityView ? httpSecurityReads(prefix, securityView) : undefined;
	const httpSecurityPaths = monitoringReads ? [...monitoringReads.keys()] : undefined;
	const suspiciousUserLogRead = httpSecurityPaths?.find(
		endpoint => monitoringReads?.get(endpoint) === "suspicious-user-logs",
	);
	let missingSuspiciousSubjectNavigation: number | undefined;
	let missingSuspiciousSubjectReads = 0;
	const monitoringAggregation = [...(monitoringReads ?? [])].find(
		([, read]) => read === "event-aggregation" || read === "access-aggregation",
	);
	const activeAggregation =
		monitoringAggregation?.[0] ?? cdnRequestsPaths?.find(endpoint => endpoint.endsWith("/aggregation"));
	const aggregationPage = (address: string) =>
		address === proxy.origin + prefix + path ||
		(securityView && address === proxy.origin + prefix + securityView.landing);
	const monitoringHistory =
		securityView?.view === "alerts" ? alertsHistoryAggregationPath(prefix, securityView.namespace) : undefined;
	const activeMonitoringHistory = () => page.url() === proxy.origin + prefix + path + ";scope=all";
	const requiredMonitoringTabs = securityView ? httpSecurityTabs(securityView) : [];
	const atiPaths = atiSurveyReads(prefix, path);
	const atiReads = atiPaths ? [...atiPaths.keys()] : undefined;
	const botDefenseRead = botDefenseSurveyRead(path, prefix);
	const botReportNamespace = botReportHistoryNamespace(path);
	const botReportRead = botReportNamespace ? botReportHistoryReadPath(prefix, botReportNamespace) : undefined;
	const defaultBotHistoryRead =
		botReportNamespace === "system" ? botReportHistoryReadPath(prefix, "default") : undefined;
	const httpMonitorNamespace = httpMonitorViewNamespace(path);
	const allMonitors = httpMonitorNamespace ? allHttpMonitorsPath(httpMonitorNamespace) : undefined;
	const httpMonitorHealthRead = httpMonitorNamespace
		? httpMonitorHealthReadPath(prefix, httpMonitorNamespace)
		: undefined;
	const httpMonitorList = httpMonitorNamespace
		? prefix + httpMonitorCollection.replace("{namespace}", httpMonitorNamespace)
		: undefined;
	const defaultHttpMonitorDashboard = allHttpMonitorsPath("default").replace(/all-monitors$/, "dashboard");
	const httpMonitorFallbackList =
		httpMonitorNamespace === "shared" || httpMonitorNamespace === "system"
			? prefix + httpMonitorCollection.replace("{namespace}", "default")
			: undefined;
	const csdRead = csdScope ? csdSurveyReadPath(prefix, csdScope) : undefined;
	const csdScriptRead = csdScope?.operation === "scripts" ? csdRead : undefined;
	const countedReadPath =
		cdnRead ?? alertsAggregation ?? botReportRead ?? botDefenseRead?.path ?? httpMonitorHealthRead ?? csdScriptRead;
	const countedReadPaths =
		cdnRequestsPaths ??
		atiReads ??
		billingPaths ??
		dnsControlReads ??
		httpSecurityPaths ??
		auditPaths ??
		virtualReads ??
		distributedView?.observedReads ??
		(countedReadPath ? [countedReadPath] : []);
	const scopedRead = csdRead ?? botReportRead ?? botDefenseRead?.path ?? httpMonitorHealthRead;
	const csdDashboardRead = csdScope?.dashboard ? csdRead : undefined;
	const defaultCsdDashboard = "/web/workspaces/client-side-defense/namespaces/default/monitoring/dashboard";
	const defaultCsdDashboardRead =
		csdScope?.dashboard && (csdScope.namespace === "shared" || csdScope.namespace === "system")
			? csdSurveyReadPath(prefix, csdSurveyScope(defaultCsdDashboard)!)
			: undefined;
	const loadBalancerNamespace = httpLoadBalancerListNamespace(path);
	const loadBalancerReads = loadBalancerNamespace
		? Object.values(httpLoadBalancerBootstrapPaths(prefix, loadBalancerNamespace))
		: undefined;
	const loadBalancerList = loadBalancerNamespace
		? `${prefix}/api/config/namespaces/${loadBalancerNamespace}/http_loadbalancers`
		: undefined;
	const botInfrastructure =
		/^\/web\/workspaces\/bot-defense\/namespaces\/([a-z0-9][a-z0-9-]{0,62})\/manage\/bot-infrastructure$/.exec(
			path,
		)?.[1];
	const tcp = tcpLoadBalancerSurvey(path, prefix);
	const botInfrastructureSuggest = botInfrastructure
		? `${prefix}/api/shape/bot/namespaces/${botInfrastructure}/suggest-values`
		: undefined;
	const readPaths =
		cdnRequestsPaths ??
		(cdnRead ? [cdnRead] : undefined) ??
		atiReads ??
		graphPaths ??
		distributedView?.observedReads ??
		virtualReads ??
		accessLogPaths ??
		waapPaths ??
		auditPaths ??
		transitReads ??
		(alertsAggregation ? [alertsAggregation] : undefined) ??
		billingPaths ??
		loadBalancerReads ??
		httpSecurityPaths ??
		(scopedRead ? [scopedRead] : undefined) ??
		dnsControlReads;
	const botDeploymentNamespace = botDeploymentStatusRoute.exec(path)?.[1];
	const botDeploymentListPath = botDeploymentNamespace
		? `${prefix}/api/shape/bot/custom/namespaces/${botDeploymentNamespace}/bot_deployments`
		: undefined;
	const botPolicy = botPolicyScope(path, prefix);
	const defaultPolicyLanding = "/web/workspaces/bot-defense/namespaces/default/manage/bot-policies/endpoint-policy";
	const systemBotManagement = "/web/workspaces/bot-defense/namespaces/system/manage";
	const requestedBotPolicyRead = botPolicy?.read ?? botDeploymentListPath;
	const systemBotPolicyFallback =
		botPolicy?.landing.startsWith(systemBotManagement + "/bot-policies/") || botDeploymentNamespace === "system";
	const defaultBotPolicyRead = systemBotPolicyFallback
		? `${prefix}/api/shape/bot/namespaces/default/bot_endpoint_policys`
		: undefined;
	const managementBreadcrumb = path.startsWith(systemBotManagement + "/")
		? systemBotManagementBreadcrumbs.get(path.slice(systemBotManagement.length))
		: undefined;
	const defaultBotManagementView = managementBreadcrumb
		? path.replace("/namespaces/system/", "/namespaces/default/")
		: undefined;
	const defaultBotInfrastructure = "/web/workspaces/bot-defense/namespaces/default/manage/bot-infrastructure";
	const defaultBotSuggestValues =
		path === systemBotManagement + "/bot-infrastructure"
			? `${prefix}/api/shape/bot/namespaces/default/suggest-values`
			: undefined;
	const recoverBotPolicyScope =
		target.mode === "managed_support" &&
		botPolicy &&
		botPolicy.landing !== defaultPolicyLanding &&
		path.endsWith("/manage/applications");
	const [drawerPage = "", drawerView] = path.split("(overlay:object-editor;mode=view;", 2);
	const legacyApplicationDrawer =
		target.subject?.kind === "protected_application" &&
		drawerView !== undefined &&
		drawerPage.endsWith("/manage/applications") &&
		botPolicyScope(drawerPage, prefix);
	const endpointPolicyDrawerAlias =
		target.subject?.kind === "bot_endpoint_policy" &&
		drawerView !== undefined &&
		drawerPage.endsWith("/manage/bot-policies") &&
		botPolicyScope(drawerPage, prefix);
	const endpointPolicyDrawerPath = endpointPolicyDrawerAlias
		? endpointPolicyDrawerAlias.landing + path.slice(drawerPage.length)
		: undefined;
	const protectedApplicationDrawerPath = legacyApplicationDrawer
		? legacyApplicationDrawer.landing + path.slice(drawerPage.length)
		: undefined;
	const protectedApplicationDrawerTemplate = protectedApplicationDrawerPath
		? template.replace("/manage/applications(", "/manage/bot-policies/endpoint-policy(")
		: undefined;
	const strippedProtectedApplicationDrawer = (route: string | undefined) =>
		legacyApplicationDrawer &&
		(route === legacyApplicationDrawer.landing ||
			(target.mode === "managed_support" && route === defaultPolicyLanding));
	const botCoverageNamespace = botCoverageRoute.exec(path)?.[1];
	const botCoverageApi = botCoverageNamespace
		? `${prefix}/api/shape/bot/namespaces/${botCoverageNamespace}`
		: undefined;
	const categoriesPath = botCoverageApi ? botCoverageApi + "/reporting/endpoint/categories" : undefined;
	const botCoverageSummary = botCoverageApi ? botCoverageApi + "/v2/reporting/endpoint/summary" : undefined;
	const botCoverageReads = botCoverageApi
		? new Set(botCoverageReportPaths.map(suffix => botCoverageApi + suffix))
		: undefined;
	let botCoverageInventory: Awaited<ReturnType<typeof readScopedInventory>>;
	let httpMonitorInventory: ReturnType<typeof readScopedInventory> | undefined;
	let httpMonitorEmptyInventoryVerified = false;
	const inspectedReads = new Set<string>();
	const httpMonitorDefaultNamespaceBoundary = (route: string) =>
		route === defaultHttpMonitorDashboard &&
		httpMonitorFallbackList !== undefined &&
		inspectedReads.has(httpMonitorFallbackList);
	const scopedRefusalNavigation = new WeakMap<HTTPRequest, number>();
	const objectReadNavigation = new WeakMap<HTTPRequest, number>();
	const namespaceAlertLookup =
		isNamespaceAlertPoliciesDrawer(path) &&
		target.subject?.kind === "namespace" &&
		target.subject.name === target.subject.namespace
			? `${prefix}/api/config/namespaces/${target.subject.namespace}/namespaces`
			: undefined;
	let namespaceAlertLookupNotFound = false;
	const botDetectionSchemas =
		target.subject?.kind === "bot_detection_rule" &&
		path.includes("/manage/reports/bot_detection_rule_updates(overlay:object-editor;mode=view;")
			? ["/formFieldsGet.json", "/formFieldsObject.json"].map(
					endpoint => prefix + "/api/schemas/pbjson/extschema/ves.io/schema/pbac/bot_detection_rule" + endpoint,
				)
			: undefined;
	const failedBotDetectionSchemas = new Set<string>();
	const cdnRequests = cdnRequestsObjectRead(target);
	const cdnRequestsBoundary = (route: string, snapshot: Structure) =>
		route === path &&
		cdnRequests !== undefined &&
		exactObjectRead &&
		snapshot.cdnPerformanceLoadBalancerVisible &&
		snapshot.headings.includes("Feature not configured");
	const botDetectionRuleDrawerBoundary = (route: string, snapshot: Structure) =>
		route === path &&
		botDetectionSchemas?.every(endpoint => failedBotDetectionSchemas.has(endpoint)) === true &&
		!requestSummaryTruncated &&
		snapshot.drawerFormVisible &&
		!snapshot.readOnlyDrawerSubject &&
		!snapshot.subjectVerified;
	const namespaceAlertDrawerBoundary = (route: string, snapshot: Structure) =>
		route === path &&
		namespaceAlertLookupNotFound &&
		!requestSummaryTruncated &&
		snapshot.drawerFormVisible &&
		!snapshot.readOnlyDrawerSubject &&
		!snapshot.subjectVerified;
	const refusedScopedReads = new Set<string>();
	const checkedDefaultBotPolicy = (route: string, snapshot: Structure) =>
		route === defaultPolicyLanding &&
		defaultBotPolicyRead !== undefined &&
		requestedBotPolicyRead !== undefined &&
		inspectedReads.has(defaultBotPolicyRead) &&
		!inspectedReads.has(requestedBotPolicyRead) &&
		snapshot.botPolicyTableVisible;
	const checkedDefaultBotManagementView = (route: string, snapshot: Structure) =>
		route === defaultBotManagementView &&
		snapshot.breadcrumbs.at(-1) === managementBreadcrumb &&
		(managementBreadcrumb !== "Mobile Base Configurations" || snapshot.headings.includes("Bot Defense")) &&
		(!defaultBotHistoryRead || (!requestSummaryTruncated && refusedScopedReads.has(defaultBotHistoryRead)));
	const checkedDefaultBotAuditView = (route: string, snapshot: Structure) =>
		route === defaultBotAuditView &&
		defaultBotAuditReads?.every(read => refusedScopedReads.has(read)) === true &&
		!requestSummaryTruncated &&
		snapshot.breadcrumbs.at(-1) === "Audit Logs";
	const checkedDefaultBotInfrastructure = (route: string, snapshot: Structure) =>
		route === defaultBotInfrastructure &&
		defaultBotSuggestValues !== undefined &&
		refusedScopedReads.has(defaultBotSuggestValues) &&
		hasMarker(snapshot, catalog.normalize(route), target, false);

	const cdnDefaultNamespaceBoundary = (route: string) =>
		route === defaultCdnPerformance &&
		defaultCdnMetrics !== undefined &&
		refusedScopedReads.has(defaultCdnMetrics) &&
		inspectedReads.size === 0;
	const csdDefaultNamespaceBoundary = (route: string) =>
		route === defaultCsdDashboard &&
		defaultCsdDashboardRead !== undefined &&
		refusedScopedReads.has(defaultCsdDashboardRead) &&
		inspectedReads.size === 0;
	const siteMapDefaultNamespaceBoundary = (route: string) =>
		route === defaultSiteMap &&
		defaultGraphsOnRestrictedSiteMap?.every(graph => refusedScopedReads.has(graph)) &&
		inspectedReads.size === 0;
	let navigationId = 0;
	const cdp = await page.createCDPSession();
	const requests: RequestStatus[] = [];
	const responses: ResponseEvidence[] = [];
	const readiness: Readiness[] = [];
	const toastRecoveries: ToastRecovery[] = [];
	const discovered = new Map<string, SurveyJob>();
	const progress = structuredClone(target.progress ?? { pending: [], done: [], controls: [] });
	const observationKey = (control: ObservedControl) => JSON.stringify({ ...control, selected: undefined });
	const controls = new Map(progress.controls.map(control => [observationKey(control), control]));
	const structure: Omit<Structure, "controls" | "tableState">[] = [];
	const pending = new Set<HTTPRequest>();
	const captures = new Set<Promise<void>>();
	let activity = performance.now();
	let exactObjectRead = false;
	let navigationScriptFailure = false;
	let bootstrapScriptFailure = false;
	const requestSummary = new Map<string, RequestStatus & { count: number }>();
	let requestsTruncated = false;
	let requestSummaryTruncated = false;
	let firstRateLimit: RequestStatus | undefined;
	let localSessionExpired = false;
	const paginationGaps = new Set<"next-control-unavailable" | "not-advanced" | "visit-budget">();
	const captured = new Set<SurveyCapturePhase>();
	const captureFailures = new Set<SurveyCapturePhase>();
	const captureScreenshot = async (phase: SurveyCapturePhase) => {
		if (!target.capture || captured.has(phase) || captureFailures.has(phase)) return;
		try {
			await target.capture(phase);
			captured.add(phase);
		} catch {
			captureFailures.add(phase);
		}
	};
	let collecting = true;
	let widenedViewport = false;
	let action = "navigation";
	const pendingReportReads = new Map<HTTPRequest, string>();
	const atiMonthlyReads = new Map<HTTPRequest, AtiMonthlyRead>();
	const csdScriptReads = new Map<HTTPRequest, SurveyRead<string>>();
	const reportAggregations = new Map<HTTPRequest, SurveyRead<string>>();
	let readSequence = 0;
	let reportReadsRequested = 0;
	let reportReadsInspected = 0;
	let distributedAppsGraphReadsUnavailable = 0;
	const uninspectedCsdDashboardReads = new Map<HTTPRequest, string>();
	let csdDashboardReadsRequested = 0;
	let csdDashboardReadsInspected = 0;
	const responseGaps = new Set(progress.responseGaps);
	const tcpPolicyBoundary = (snapshot: Structure, route: string) =>
		route === path &&
		Boolean(
			tcp?.refusedReports.length &&
				!requestSummaryTruncated &&
				tcp.refusedReports.every(read => refusedScopedReads.has(read)) &&
				tcp.reads.every(read => inspectedReads.has(read)) &&
				(tcp.view === "dashboard"
					? snapshot.tcpDashboardVisible
					: snapshot.tableHeaders[0] === "Traffic from Country" && snapshot.tableHeaders[1] === "Traffic to Site"),
		);
	const checkedBotCoveragePolicy = (snapshot: Structure, route: string) =>
		route === path &&
		botCoverageInventory?.hasSubjects === true &&
		botCoverageSummary !== undefined &&
		refusedScopedReads.has(botCoverageSummary) &&
		!requestSummaryTruncated &&
		(snapshot.headings.includes("Protection Coverage Report") ||
			snapshot.breadcrumbs.at(-1) === "Protection Coverage Report");
	const checkedDefaultView = (route: string, snapshot: Structure) =>
		defaultView !== undefined &&
		route === defaultViewLanding &&
		!requestSummaryTruncated &&
		(!botCoverageNamespace || botCoverageInventory?.empty === true) &&
		(optionalDefaultViewRefusals || [...defaultViewReads].every(read => refusedScopedReads.has(read))) &&
		[...requestSummary.values()].every(
			request =>
				request.boundary !== "method-refused" ||
				(request.method === "POST" &&
					request.refusedPath !== undefined &&
					defaultViewReads.has(request.refusedPath)),
		) &&
		defaultView.breadcrumbs.every(
			(label, index) => snapshot.breadcrumbs.at(index - defaultView.breadcrumbs.length) === label,
		) &&
		(!defaultView.heading || snapshot.headings.includes(defaultView.heading));
	let currentResponseGap = false;
	let responseEvidenceKey = "navigation";

	const privatePath = (request: HTTPRequest) => {
		if (!URL.canParse(request.url())) return undefined;
		const url = new URL(request.url());
		return url.origin === proxy.origin ? url.pathname : undefined;
	};
	const record = (entry: RequestStatus) => {
		if (entry.status === 429) firstRateLimit ??= entry;
		if (requests.length < requestLogLimit) requests.push(entry);
		else requestsTruncated = true;
		const key = JSON.stringify(entry);
		const previous = requestSummary.get(key);
		if (previous) previous.count++;
		else if (requestSummary.size < requestLogLimit) requestSummary.set(key, { ...entry, count: 1 });
		else requestSummaryTruncated = true;
	};
	const retainQuery = <Query>(
		request: HTTPRequest,
		reads: Map<HTTPRequest, SurveyRead<Query>>,
		parse: (postData: string | undefined) => Query | undefined,
	) => {
		const read: SurveyRead<Query> = {
			sequence: ++readSequence,
			navigation: navigationId,
			action: responseEvidenceKey,
		};
		reads.set(request, read);
		const capture = request.fetchPostData().then(
			postData => {
				read.query = parse(postData);
			},
			() => {},
		);
		captures.add(capture);
		void capture.then(() => captures.delete(capture));
	};
	const track = (request: HTTPRequest) => {
		const path = privatePath(request);
		if (
			!path ||
			isHeartbeat(path, prefix) ||
			!["document", "script", "stylesheet", "fetch", "xhr", "other"].includes(request.resourceType())
		)
			return;
		if (
			request.method() === "POST" &&
			(defaultGraphsOnRestrictedSiteMap?.includes(path) ||
				path === defaultCdnMetrics ||
				path === defaultCsdDashboardRead ||
				path === defaultBotSuggestValues ||
				path === defaultBotHistoryRead ||
				defaultBotAuditReads?.includes(path) ||
				defaultViewReads.has(path) ||
				path === botInfrastructureSuggest ||
				path === botCoverageSummary ||
				path === suspiciousUserLogRead ||
				tcp?.refusedReports.includes(path)) &&
			new URL(request.url()).search === ""
		)
			scopedRefusalNavigation.set(request, navigationId);
		if (
			request.method() === "GET" &&
			(objectReads.has(path) || path === namespaceAlertLookup || botDetectionSchemas?.includes(path))
		)
			objectReadNavigation.set(request, navigationId);
		if (countedReadPaths.includes(path) && request.method() === "POST") {
			reportReadsRequested++;
			pendingReportReads.set(request, responseEvidenceKey);
			if (atiPaths?.get(path) === "bot/transactions") retainQuery(request, atiMonthlyReads, atiMonthlyQuery);
			if (path === csdScriptRead && csdScope && new URL(request.url()).search === "")
				retainQuery(request, csdScriptReads, postData => csdScriptReadQuery(postData, csdScope.namespace));
			if (path === activeAggregation && aggregationPage(page.url()) && !new URL(request.url()).search)
				retainQuery(request, reportAggregations, postData => {
					if (postData === undefined) return;
					try {
						const value: unknown = JSON.parse(postData);
						if (
							value &&
							typeof value === "object" &&
							!Array.isArray(value) &&
							(securityView && monitoringAggregation
								? validHttpSecurityRead(
										value as Record<string, unknown>,
										monitoringAggregation[1],
										securityView,
									)
								: cdnRequestsScope &&
									validCdnRequestsRead(value as Record<string, unknown>, "aggregation", cdnRequestsScope))
						)
							return postData;
					} catch {
						return;
					}
				});
		}
		if (path === csdDashboardRead && request.method() === "POST") {
			csdDashboardReadsRequested++;
			uninspectedCsdDashboardReads.set(request, responseEvidenceKey);
		}
		pending.add(request);
		activity = performance.now();
	};
	const completed = (request: HTTPRequest) => {
		if (pending.delete(request)) activity = performance.now();
		if (objectReadNavigation.get(request) !== navigationId || request.response()?.status() !== 200) return;
		const path = privatePath(request);
		if (path && objectReads.has(path)) exactObjectRead = true;
	};
	const response = (reply: HTTPResponse) => {
		const request = reply.request();
		const path = privatePath(request);
		const boundary = path ? reply.headers()[consoleBoundaryHeader] : undefined;
		if (path && path === suspiciousUserLogRead && boundary === "missing-subject" && reply.status() === 400) {
			missingSuspiciousSubjectNavigation = scopedRefusalNavigation.get(request);
			missingSuspiciousSubjectReads++;
			pendingReportReads.delete(request);
		}
		if (
			path &&
			path === namespaceAlertLookup &&
			reply.status() === 404 &&
			!boundary &&
			objectReadNavigation.get(request) === navigationId
		)
			namespaceAlertLookupNotFound = true;
		if (
			path &&
			botDetectionSchemas?.includes(path) &&
			!boundary &&
			objectReadNavigation.get(request) === navigationId
		) {
			if (reply.status() === 502) failedBotDetectionSchemas.add(path);
			else failedBotDetectionSchemas.delete(path);
		}
		if (
			path &&
			boundary === "method-refused" &&
			reply.status() === 405 &&
			scopedRefusalNavigation.get(request) === navigationId
		)
			refusedScopedReads.add(path);
		if (
			path &&
			(billingPaths?.includes(path) || transitReads?.includes(path)) &&
			request.method() === "POST" &&
			reply.status() !== 200
		) {
			responseGaps.add(responseEvidenceKey);
			currentResponseGap = true;
		}
		if (csdRead && path === csdRead && request.method() === "POST" && reply.status() >= 400) {
			responseGaps.add(responseEvidenceKey);
			currentResponseGap = true;
		}
		if (boundary === "session-expired") localSessionExpired = true;
		if (path && request.resourceType() === "script" && reply.status() >= 500) navigationScriptFailure = true;
		record({
			method: request.method(),
			resource: request.resourceType(),
			status: reply.status(),
			...(boundary ? { boundary } : {}),
			...(reply.status() === 405 ? { refusedPath: privatePath(request) } : {}),
			...(reply.status() === 429 ? { retryAfter: reply.headers()["retry-after"] } : {}),
		});
		if (reply.status() >= 400 && pending.delete(request)) activity = performance.now();
	};
	const failed = (request: HTTPRequest) => {
		const read = atiMonthlyReads.get(request) ?? csdScriptReads.get(request) ?? reportAggregations.get(request);
		if (
			read &&
			pendingReportReads.has(request) &&
			!request.response() &&
			request.failure()?.errorText === "net::ERR_ABORTED"
		) {
			read.cancelledAfter = readSequence;
		}
		if (pending.delete(request)) activity = performance.now();
		record({ method: request.method(), resource: request.resourceType() });
	};
	const add = (job: SurveyJob) => {
		if (job.template !== template && !catalog.routes.has(job.template)) discovered.set(job.template, job);
	};
	const attributed = new WeakSet<HTTPRequest>();
	const unobserve = proxy.observeResponses?.((source, method) => {
		if (isHeartbeat(source.pathname, prefix)) return undefined;
		const local = proxy.origin + source.pathname + source.search;
		const request = [...pending].find(
			item => !attributed.has(item) && item.url() === local && item.method() === method,
		);
		if (request) attributed.add(request);
		const issuedBy = action;
		const navigation = navigationId;
		const issuedKey = responseEvidenceKey;
		const category = source.pathname.slice(prefix.length).split("/", 2)[1] ?? "";
		return reply => {
			if (!collecting) return;
			// The proxy has sent the response even if the renderer leaves a fetch body
			// unread and Chrome does not emit requestfinished for it.
			if (request && pending.delete(request)) activity = performance.now();
			if (
				method === "GET" &&
				reply.status === 200 &&
				reply.gap !== "stream-failed" &&
				navigation === navigationId &&
				objectReads.has(source.pathname)
			)
				exactObjectRead = true;
			const capture = (async () => {
				if (reply.gap) {
					responseGaps.add(issuedKey);
					if (issuedKey === responseEvidenceKey) currentResponseGap = true;
					responses.push({ action: issuedBy, category, outcome: reply.gap });
					return;
				}
				try {
					const evidence = await collectConsoleResponseReferences(
						reply.body?.toString("utf8") ?? "",
						reply.contentType,
						{ source, prefix, catalog },
						reply.location,
						reply.jsonReferences,
					);
					if (!collecting) return;
					const matchingRead =
						(!source.search &&
							((method === "POST" && readPaths?.includes(source.pathname)) ||
								(method === "GET" && source.pathname === botDeploymentListPath))) ||
						(method === "GET" &&
							(tcp?.reads.includes(source.pathname) ||
								source.pathname === virtualInventory ||
								source.pathname === supportRead ||
								(source.pathname === loadBalancerList &&
									(!source.search ||
										(source.searchParams.size === 1 && source.searchParams.has("report_fields")))) ||
								source.pathname === csdList?.read ||
								((source.pathname === httpMonitorList || source.pathname === httpMonitorFallbackList) &&
									(!source.search ||
										(source.searchParams.size === 1 && source.searchParams.has("report_fields")))))) ||
						(dataReceivers &&
							method === "GET" &&
							dataReceiversCollection.test(source.pathname.slice(prefix.length)) &&
							(!source.search ||
								(source.searchParams.size === 1 && source.searchParams.has("report_fields")))) ||
						(method === "GET" &&
							(source.pathname === botPolicy?.read || source.pathname === defaultBotPolicyRead) &&
							source.searchParams.size === 1 &&
							source.searchParams.get("report_fields") === "");
					const graphUnavailable =
						request &&
						reply.status === 404 &&
						reply.jsonReferences &&
						matchingRead &&
						distributedGraphPaths?.includes(source.pathname) &&
						pendingReportReads.delete(request);
					if (graphUnavailable) {
						distributedAppsGraphReadsUnavailable++;
						if (navigation === navigationId) unavailableGraphPaths.add(source.pathname);
					}
					if (navigation === navigationId && reply.status === 200 && reply.jsonReferences && matchingRead) {
						inspectedReads.add(source.pathname);
					}
					if (
						request &&
						countedReadPaths.includes(source.pathname) &&
						matchingRead &&
						reply.status === 200 &&
						reply.jsonReferences &&
						pendingReportReads.delete(request)
					) {
						reportReadsInspected++;
						const read =
							atiMonthlyReads.get(request) ?? csdScriptReads.get(request) ?? reportAggregations.get(request);
						if (read) read.inspected = true;
					}
					if (
						request &&
						source.pathname === csdDashboardRead &&
						!source.search &&
						reply.status === 200 &&
						reply.jsonReferences &&
						uninspectedCsdDashboardReads.delete(request)
					)
						csdDashboardReadsInspected++;
					for (const job of evidence.discovered) add(job);
					responses.push({ action: issuedBy, category, outcome: "inspected", references: evidence.references });
				} catch {
					responseGaps.add(issuedKey);
					if (issuedKey === responseEvidenceKey) currentResponseGap = true;
					responses.push({ action: issuedBy, category, outcome: "parse-failed" });
				}
			})();
			captures.add(capture);
			void capture.then(() => captures.delete(capture));
		};
	});
	const landing = () => routePath(page.url(), target);
	const landingTemplate = (route: string) => {
		if (route === path) return template;
		if (route === protectedApplicationDrawerPath && protectedApplicationDrawerTemplate)
			return protectedApplicationDrawerTemplate;
		return catalog.normalize(route);
	};
	const rateLimit = () => firstRateLimit;
	let botPolicyScopeRecoveries = 0;
	const finish = (result: SurveyResult, interactions: "complete" | "pending" | "unavailable" = "unavailable") => {
		if (localSessionExpired || Date.now() >= proxy.expires * 1000) throw new SurveySessionExpired();
		const limited = rateLimit();
		if (limited) result = { outcome: "rate-limited", retryAfterMs: retryAfterMs(limited.retryAfter, 0) };
		const cancelledAtiReads = confirmedAtiMonthlyCancellations(atiMonthlyReads.values());
		for (const [request, read] of atiMonthlyReads)
			if (cancelledAtiReads.has(read.sequence)) pendingReportReads.delete(request);
		const cancelledCsdScriptReads = confirmedReadCancellations(
			csdScriptReads.values(),
			(query, replacement) => query === replacement,
		);
		for (const [request, read] of csdScriptReads)
			if (cancelledCsdScriptReads.has(read.sequence)) pendingReportReads.delete(request);
		const cancelledAggregationReads = confirmedReadCancellations(reportAggregations.values(), (a, b) => a === b);
		for (const [request, read] of reportAggregations)
			if (cancelledAggregationReads.has(read.sequence)) pendingReportReads.delete(request);
		for (const key of pendingReportReads.values()) responseGaps.add(key);
		for (const key of uninspectedCsdDashboardReads.values()) responseGaps.add(key);
		progress.responseGaps = [...responseGaps];
		const finalUrl = URL.canParse(page.url()) ? new URL(page.url()) : undefined;
		const leftScopeAfterBootstrap =
			result.outcome === "policy-blocked" && finalUrl?.origin === proxy.origin && !landing();
		const bootstrapAuthorizationFailed =
			(result.outcome === "access-denied" ||
				((leftScopeAfterBootstrap ||
					result.outcome === "inconclusive" ||
					result.outcome === "subject-unconfirmed") &&
					readiness.some(step => step.action === "navigation" && !step.settled))) &&
			[...requests, ...requestSummary.values()].some(
				request =>
					request.method === "GET" && request.status === 401 && request.boundary === "upstream-authorization",
			);
		if (bootstrapAuthorizationFailed && leftScopeAfterBootstrap) result = { outcome: "access-denied" };
		return {
			result,
			...(bootstrapAuthorizationFailed ? { bootstrapAuthorizationFailed: true as const } : {}),
			coverage: {
				interactions,
				responses:
					!proxy.observeResponses ||
					responseGaps.size ||
					requestSummaryTruncated ||
					captures.size ||
					pending.size ||
					readiness.some(step => !step.settled) ||
					toastRecoveries.some(toast => !toast.cleared)
						? ("gap" as const)
						: ("complete" as const),
			},
			progress,
			discovered: [...discovered.values()],
			controls: [...controls.values()],
			structure,
			requests,
			requestsTruncated,
			...(requestsTruncated ? { requestSummary: [...requestSummary.values()], requestSummaryTruncated } : {}),
			exactObjectRead,
			...(namespaceAlertLookup ? { namespaceAlertLookupNotFound } : {}),
			...(botDetectionSchemas ? { botDetectionSchemasFailed: failedBotDetectionSchemas.size } : {}),
			...(bootstrapScriptFailure ? { bootstrapScriptFailure: true as const } : {}),
			...(botCoverageInventory ? { botCoverageInventory } : {}),
			...(cdnRead ? { cdnReadsRequested: reportReadsRequested, cdnReadsInspected: reportReadsInspected } : {}),
			...(graphPaths ? { exactSiteMapReads: inspectedReads.size } : {}),
			...(distributedView
				? {
						distributedAppsReadsRequested: reportReadsRequested,
						distributedAppsReadsInspected: reportReadsInspected,
						distributedAppsDistinctReads: distributedView.reads.filter(
							read => inspectedReads.has(read) || unavailableGraphPaths.has(read),
						).length,
						distributedAppsGraphReadsUnavailable,
					}
				: {}),
			...(accessLogPaths ? { exactAccessLogReads: inspectedReads.size } : {}),
			...(waapPaths ? { exactWaapReads: inspectedReads.size } : {}),
			...(auditPaths
				? {
						exactAuditLogReads: inspectedReads.size,
						auditReadsRequested: reportReadsRequested,
						auditReadsInspected: reportReadsInspected,
					}
				: {}),
			...(alertsAggregation
				? {
						alertsHistoryInspected: reportReadsInspected > 0,
						alertsReadsRequested: reportReadsRequested,
						alertsReadsInspected: reportReadsInspected,
					}
				: {}),
			...(csdList ? { csdNetworkListInspected: inspectedReads.has(csdList.read) } : {}),
			...(csdRead ? { csdListInspected: inspectedReads.has(csdRead) } : {}),
			...(csdScriptRead
				? {
						csdScriptReadsRequested: reportReadsRequested,
						csdScriptReadsInspected: reportReadsInspected,
						csdScriptReadsCancelled: cancelledCsdScriptReads.size,
					}
				: {}),
			...(csdDashboardRead ? { csdDashboardReadsRequested, csdDashboardReadsInspected } : {}),
			...(httpSecurityPaths
				? {
						httpSecurityReadsRequested: reportReadsRequested,
						httpSecurityReadsInspected: reportReadsInspected,
						httpSecurityReadsCancelled: cancelledAggregationReads.size,
						...(missingSuspiciousSubjectReads
							? { httpSecurityMissingSubjectReads: missingSuspiciousSubjectReads }
							: {}),
						...(monitoringHistory ? { httpSecurityHistoryInspected: inspectedReads.has(monitoringHistory) } : {}),
					}
				: {}),
			...(dnsPaths ? { dnsReadsRequested: reportReadsRequested, dnsReadsInspected: reportReadsInspected } : {}),
			...(transitReads ? { exactTransitUsageReads: inspectedReads.size } : {}),
			...(billingRead
				? {
						billingSummaryInspected: inspectedReads.has(billingRead),
						billingDetailsInspected: Boolean(billingDetailsRead && inspectedReads.has(billingDetailsRead)),
						billingReadsRequested: reportReadsRequested,
						billingReadsInspected: reportReadsInspected,
					}
				: {}),
			...(cdnRequestsScope
				? {
						cdnRequestsObjectVerified,
						cdnRequestsReadsRequested: reportReadsRequested,
						cdnRequestsReadsInspected: reportReadsInspected,
						cdnRequestsReadsCancelled: cancelledAggregationReads.size,
					}
				: {}),
			...(virtualInventory ? { virtualSiteInventoryInspected: inspectedReads.has(virtualInventory) } : {}),
			...(virtualReads
				? { virtualSiteReadsRequested: reportReadsRequested, virtualSiteReadsInspected: reportReadsInspected }
				: {}),
			...(supportRead ? { supportDetailInspected: inspectedReads.has(supportRead) } : {}),
			...(dataReceivers ? { dataReceiversListInspected: inspectedReads.size > 0 } : {}),
			...(botDeploymentListPath ? { botDeploymentListInspected: inspectedReads.has(botDeploymentListPath) } : {}),
			...(loadBalancerReads && loadBalancerList
				? {
						loadBalancerBootstrapReadsInspected: loadBalancerReads.filter(read => inspectedReads.has(read))
							.length,
						loadBalancerListInspected: inspectedReads.has(loadBalancerList),
					}
				: {}),
			...(atiReads
				? {
						atiReadsRequested: reportReadsRequested,
						atiReadsInspected: reportReadsInspected,
						atiReadsCancelled: cancelledAtiReads.size,
					}
				: {}),
			...(httpMonitorHealthRead
				? {
						httpMonitorHealthReadsRequested: reportReadsRequested,
						httpMonitorHealthReadsInspected: reportReadsInspected,
						...(httpMonitorEmptyInventoryVerified ? { httpMonitorEmptyInventoryVerified } : {}),
						...(httpMonitorFallbackList
							? { httpMonitorFallbackListInspected: inspectedReads.has(httpMonitorFallbackList) }
							: {}),
					}
				: {}),
			...(botDefenseRead
				? {
						botDefenseReadsRequested: reportReadsRequested,
						botDefenseReadsInspected: reportReadsInspected,
					}
				: {}),
			...(botReportRead
				? {
						botReportHistoryReadsRequested: reportReadsRequested,
						botReportHistoryReadsInspected: reportReadsInspected,
					}
				: {}),
			...(botPolicy ? { botPolicyListInspected: inspectedReads.has(botPolicy.read) } : {}),
			...(botPolicyScopeRecoveries ? { botPolicyScopeRecoveries } : {}),
			...(defaultBotPolicyRead ? { defaultBotPolicyListInspected: inspectedReads.has(defaultBotPolicyRead) } : {}),
			...(botInfrastructureSuggest
				? { botInfrastructureSuggestRefused: refusedScopedReads.has(botInfrastructureSuggest) }
				: {}),
			...(tcp && {
				tcpView: tcp.view,
				tcpReadsInspected: tcp.reads.filter(read => inspectedReads.has(read)).length,
				tcpReportsRefused: tcp.refusedReports.filter(read => refusedScopedReads.has(read)).length,
			}),
			...(defaultBotSuggestValues
				? { defaultBotSuggestValuesRefused: refusedScopedReads.has(defaultBotSuggestValues) }
				: {}),

			responses,
			readiness,
			...(widenedViewport ? { widenedViewport: true } : {}),
			...(toastRecoveries.length ? { toastRecoveries } : {}),
			...(target.capture ? { screenshots: [...captured], screenshotFailures: [...captureFailures] } : {}),
			...(paginationGaps.size ? { paginationGaps: [...paginationGaps] } : {}),
			...(finalUrl?.origin === proxy.origin ? { privateLandingPath: finalUrl.pathname } : {}),
			landingScope: !finalUrl
				? "invalid"
				: finalUrl.origin === proxy.origin
					? landing()
						? "scoped"
						: "local-outside-scope"
					: finalUrl.protocol === "chrome-error:"
						? "browser-error"
						: "external",
		};
	};
	const collect = (current: Structure, trail: Branch, before?: Structure) => {
		const { controls: candidates, tableState: _tableState, refusalToast: _refusalToast, ...details } = current;
		structure.push(details);
		for (const candidate of candidates) {
			const prior = before && locateControl(before.controls, candidate, controlIdentity);
			if (prior && prior.selected === candidate.selected) continue;
			const {
				href,
				action: _action,
				open: _open,
				panelVisible: _visible,
				panel: _panel,
				notificationToggle: _notifications,
				focused: _focus,
				...control
			} = candidate;
			if (noAction.test(control.label)) continue;
			const found = href && routePath(href, target);
			const destination = found ? catalog.normalize(found) : undefined;
			if (found && destination) add({ template: destination, path: found });
			const hierarchy = [...control.hierarchy];
			const activated = trail.at(-1)?.control;
			const context = !prior
				? trail
				: activated && controlIdentity(activated) === controlIdentity(candidate)
					? trail.slice(0, -1)
					: [];
			for (const parent of context) {
				const label = parent.control.label;
				if (parent.control.action !== "page" && label !== control.label && !hierarchy.includes(label))
					hierarchy.push(label);
			}
			const observation = { ...control, hierarchy, destination: destination !== template ? destination : undefined };
			const key = observationKey(observation);
			controls.set(key, { ...observation, selected: Boolean(control.selected || controls.get(key)?.selected) });
		}
	};

	const poll = (until: number) => delay(Math.min(150, Math.max(0, until - performance.now())), undefined, { signal });
	const recoverRefusalToast = (phase: ToastRecovery["phase"]) => {
		let receipt: ToastRecovery | undefined;
		let observedAddress: string | undefined;
		let pendingDismissal: number | undefined;
		let candidate: RefusalToast["close"];
		let stableSamples = 0;
		return async (toast: RefusalToast | undefined, address: string) => {
			const remaining = toast?.ids ?? [];
			if (toast && (observedAddress !== address || !receipt || receipt.cleared)) {
				receipt = {
					action,
					phase,
					dismissAttempts: 0,
					verifiedDismissals: 0,
					remaining: remaining.length,
					cleared: false,
				};
				toastRecoveries.push(receipt);
				await captureScreenshot("toast-blocked");
				observedAddress = address;
				pendingDismissal = undefined;
				candidate = undefined;
				stableSamples = 0;
			}
			if (receipt && observedAddress === address) {
				receipt.remaining = remaining.length;
				receipt.cleared = !toast;
				if (pendingDismissal !== undefined && !remaining.includes(pendingDismissal)) {
					receipt.verifiedDismissals++;
					if (!toast) await captureScreenshot("toast-dismissed");
					pendingDismissal = undefined;
				}
			}
			const close = toast?.close;
			stableSamples =
				close && candidate?.id === close.id && candidate.x === close.x && candidate.y === close.y
					? stableSamples + 1
					: 1;
			candidate = close;
			if (
				receipt &&
				close &&
				stableSamples >= 4 &&
				pendingDismissal === undefined &&
				page.url() === address &&
				!rateLimit()
			) {
				signal.throwIfAborted();
				pendingDismissal = close.id;
				receipt.dismissAttempts++;
				await page.mouse.click(close.x, close.y);
			}
			return Boolean(toast);
		};
	};

	// The page can abort a distinct aggregation as its widgets initialize. Read that
	// exact query once through the same proxy while the verified view is still active.
	const recoverAggregation = async (address: string, endpoint: string, body: string, remaining: number) => {
		signal.throwIfAborted();
		const { frameTree } = await cdp.send("Page.getFrameTree");
		const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
			frameId: frameTree.frame.id,
			worldName: "xcsh-console-survey",
		});
		signal.throwIfAborted();
		await cdp.send("Runtime.evaluate", {
			contextId: executionContextId,
			awaitPromise: true,
			expression: `(async ([address, endpoint, body, remaining]) => {
				if (location.href !== address) return;
				try {
					const reply = await fetch(endpoint, {
						method: "POST",
						mode: "same-origin",
						redirect: "error",
						headers: { "content-type": "application/json" },
						body,
						signal: AbortSignal.timeout(remaining),
					});
					await reply.body?.pipeTo(new WritableStream());
				} catch {}
			})(${JSON.stringify([address, endpoint, body, remaining])})`,
		});
	};

	const waitFor = async (
		started: number,
		budget: number,
		wanted: string,
		match: (structure: Structure, route: string) => boolean,
		choice?: Control,
	) => {
		let prior: string | undefined;
		let stableSince = performance.now();
		let settled = false;
		let reached = false;
		let current: Structure | undefined;
		let observed: Readiness["observed"];
		let controlState: Readiness["controlState"];
		const recoverToast = recoverRefusalToast("readiness");
		const recoveredAggregations = new Set<string>();
		let activatedSupportByKeyboard = false;
		while (performance.now() < started + budget) {
			signal.throwIfAborted();
			if (rateLimit()) break;
			const route = landing();
			if (!route) break;
			const address = page.url();
			try {
				const snapshot = (await inspect(cdp, target)) as Structure;
				if (page.url() !== address) {
					prior = undefined;
					continue;
				}
				const coveragePolicy = checkedBotCoveragePolicy(snapshot, route);
				const knownReportRefusal =
					snapshot.refusalToast &&
					wanted === botCoverageReadiness &&
					route === path &&
					(botCoverageInventory?.empty === true || coveragePolicy)
						? [...requestSummary.values()].filter(request => request.boundary === "method-refused")
						: [];
				const onlyExpectedReportRefusals =
					!requestSummaryTruncated &&
					knownReportRefusal.length > 0 &&
					knownReportRefusal.every(
						request =>
							request.method === "POST" &&
							request.refusedPath !== undefined &&
							(coveragePolicy
								? botCoverageReads?.has(request.refusedPath)
								: request.refusedPath === categoriesPath),
					);
				const onlyExpectedAuditRefusals =
					snapshot.refusalToast &&
					route === defaultBotAuditView &&
					!requestSummaryTruncated &&
					defaultBotAuditReads?.some(read => refusedScopedReads.has(read)) &&
					[...requestSummary.values()].every(
						request =>
							request.boundary !== "method-refused" ||
							(request.method === "POST" &&
								request.refusedPath !== undefined &&
								defaultBotAuditReads.includes(request.refusedPath)),
					);
				if (
					!onlyExpectedReportRefusals &&
					!onlyExpectedAuditRefusals &&
					!(action === "navigation" && defaultViewReads.size > 0 && checkedDefaultView(route, snapshot)) &&
					(await recoverToast(snapshot.refusalToast, address))
				) {
					reached = false;
					prior = undefined;
					await poll(started + budget);
					continue;
				}
				const { headings, breadcrumbs, tableHeaders, loading } = snapshot;
				observed = { headings, breadcrumbs, tableHeaders, loading };
				const activeControl = choice && locateControl(snapshot.controls, choice, controlIdentity);
				if (choice) {
					const control = activeControl;
					controlState = {
						found: Boolean(control),
						selected: Boolean(control?.selected),
						panelVisible: Boolean(control?.panelVisible),
						panelDeclared: Boolean(control?.panel),
					};
				}
				const now = performance.now();
				const signature = JSON.stringify([address, snapshot]);
				if (prior !== signature) stableSince = now;
				prior = signature;
				reached =
					(!snapshot.loading || (action === "navigation" && tcpPolicyBoundary(snapshot, route))) &&
					match(snapshot, route);
				if (!reached) stableSince = now;
				// The native Support button can take pointer focus without expanding.
				// Activate the same focused button with Enter if it is still closed and idle.
				if (
					!reached &&
					securityView &&
					choice?.label === "Support" &&
					choice.role === "button" &&
					choice.action === "expand" &&
					choice.panel &&
					activeControl?.focused &&
					!activeControl.open &&
					!activeControl.panelVisible &&
					route === path &&
					!snapshot.loading &&
					!activatedSupportByKeyboard &&
					!pending.size &&
					!captures.size &&
					now - Math.max(started, activity) >= 1000 &&
					now < started + budget &&
					page.url() === address
				) {
					signal.throwIfAborted();
					activatedSupportByKeyboard = true;
					await page.keyboard.press("Enter");
					prior = undefined;
					continue;
				}
				if (
					reached &&
					!pending.size &&
					!captures.size &&
					now - Math.max(stableSince, activity) >= 1000 &&
					now <= started + budget
				) {
					if (activeAggregation && aggregationPage(address)) {
						const reads = [...reportAggregations.values()].filter(
							read => read.navigation === navigationId && read.action === responseEvidenceKey,
						);
						const matched = confirmedReadCancellations(reads, (a, b) => a === b);
						const cancelled = reads.find(
							read =>
								read.query !== undefined &&
								read.cancelledAfter !== undefined &&
								!matched.has(read.sequence) &&
								!recoveredAggregations.has(read.query),
						);
						const remaining = Math.floor(started + budget - now);
						if (cancelled?.query !== undefined && remaining > 0) {
							recoveredAggregations.add(cancelled.query);
							await recoverAggregation(address, activeAggregation, cancelled.query, remaining);
							prior = undefined;
							continue;
						}
					}
					settled = true;
					current = snapshot;
					break;
				}
			} catch (error) {
				// A document replacement destroys its isolated execution world.
				if (!/context|frame|navigat/i.test(String(error))) throw error;
				prior = undefined;
			}
			await poll(started + budget);
		}
		readiness.push({
			action,
			signal: reached && !settled ? "stable-dom-and-requests" : wanted,
			elapsedMs: Math.round(performance.now() - started),
			settled,
			pendingRequests: [...new Set([...pending].map(request => request.resourceType()))].sort(),
			...(settled ? {} : { observed, controlState }),
		});
		if (settled && !currentResponseGap) responseGaps.delete(responseEvidenceKey);
		return current;
	};

	let verifiedVirtualEntry = false;
	const loadPage = async (destination: string) => {
		action =
			destination === path
				? "navigation"
				: destination === botPolicy?.landing
					? "endpoint-policy"
					: destination === protectedApplicationDrawerPath
						? "protected-application-drawer"
						: "alerts-history";
		responseEvidenceKey = action;
		currentResponseGap = false;
		exactObjectRead = false;
		namespaceAlertLookupNotFound = false;
		failedBotDetectionSchemas.clear();
		navigationScriptFailure = false;
		navigationId++;
		inspectedReads.clear();
		unavailableGraphPaths.clear();
		refusedScopedReads.clear();
		if (tcp?.name && destination === path) {
			const scope = target.inventoryContext;
			const subject = await scope?.client.readOriginPoolInventoryObject?.("tcp", "default", tcp.name, signal);
			if (!scope || !subject) return { outcome: "subject-unconfirmed" } as const;
			record({ method: "GET", resource: "fetch", status: subject.status, retryAfter: subject.retryAfter });
			if (subject.status === 429) return { outcome: "rate-limited" } as const;
			if (subject.status === 401 || subject.status === 403) return { outcome: "access-denied" } as const;
			const inventoryScope = { tenant: scope.tenant, tenantId: scope.tenantId, namespace: "default" };
			if (subject.status === 404 || subject.status === 410) {
				const collection = consoleInventoryRoutes().find(
					route =>
						route.scope.kind === "namespace" &&
						route.reader?.kind === "collection" &&
						route.reader.path === "/api/config/namespaces/{namespace}/tcp_loadbalancers" &&
						route.reader.modes.includes(target.mode),
				);
				if (!collection) return { outcome: "subject-unconfirmed" } as const;
				const response = await scope.client.readConsoleInventory(collection.id, "default", signal);
				record({ method: "GET", resource: "fetch", status: response.status, retryAfter: response.retryAfter });
				if (response.status === 429) return { outcome: "rate-limited" } as const;
				if (response.status === 401 || response.status === 403) return { outcome: "access-denied" } as const;
				const { verified, incomplete } = scopedInventoryCollection(response, inventoryScope, signal);
				return !incomplete && !verified.some(row => row.name === tcp.name)
					? ({
							outcome: "fixture-unavailable",
							fixtureCheck: { kind: "tcp_loadbalancer", outcome: "empty" },
						} as const)
					: ({ outcome: "subject-unconfirmed" } as const);
			}
			if (!namedInventoryItem(subject, inventoryScope, tcp.name)) return { outcome: "subject-unconfirmed" } as const;
		}
		if (botCoverageNamespace) {
			botCoverageInventory = await readScopedInventory(target, botCoverageNamespace, protectedApplicationCollection);
			if (botCoverageInventory?.status === 429) {
				record({ method: "GET", resource: "fetch", status: 429, retryAfter: botCoverageInventory.retryAfter });
				return { outcome: "rate-limited" } as const;
			}
		}
		if (virtualInventory && virtualSite && !verifiedVirtualEntry) {
			const list = virtualSite.collection;
			const object = virtualSite.base;
			const started = performance.now();
			const navigationTimeout = target.timeout?.navigation ?? 30_000;
			const reply = await page.goto(proxy.origin + prefix + list, {
				waitUntil: "domcontentloaded",
				timeout: navigationTimeout,
				signal,
			});
			if (reply?.status() === 401 || reply?.status() === 403) return { outcome: "access-denied" } as const;
			const arrived = await waitFor(
				started,
				navigationTimeout,
				"virtual-site-inventory-and-link",
				(snapshot, route) =>
					route === list &&
					inspectedReads.has(virtualInventory) &&
					snapshot.controls.some(control => control.href && routePath(control.href, target) === object),
			);
			if (!arrived) return { outcome: "subject-unconfirmed" } as const;
			verifiedVirtualEntry = true;
			navigationId++;
			inspectedReads.clear();
			unavailableGraphPaths.clear();
		}
		const started = performance.now();
		const reply = await page.goto(proxy.origin + prefix + destination, {
			waitUntil: "domcontentloaded",
			timeout: target.timeout?.navigation ?? 30_000,
			signal,
		});
		const status = reply?.status();
		await captureScreenshot("initial");
		if (localSessionExpired) throw new SurveySessionExpired();
		if (reply?.headers()[consoleBoundaryHeader] === "scope-refused") return { outcome: "policy-blocked" } as const;
		if (status === 401 || status === 403) return { outcome: "access-denied" } as const;
		if (status === 404 || status === 410) return { outcome: "unavailable" } as const;
		if (status && status >= 400) return { outcome: "inconclusive" } as const;
		const verifyHistoryTab = destination === historyPath && alertsHistory?.requireAllTab;
		const current = await waitFor(
			started,
			target.timeout?.navigation ?? 30_000,
			verifyHistoryTab
				? "alerts-history-and-selected-tab"
				: cdnRequestsScope
					? "cdn-requests-object-and-reads"
					: target.subject
						? "verified-subject"
						: botCoverageNamespace
							? botCoverageReadiness
							: graphPaths
								? "site-map-panel-and-reads"
								: accessLogPaths
									? "access-log-panel-and-reads"
									: botDeploymentListPath
										? "bot-deployment-table-and-list"
										: waapPaths
											? "waap-dashboard-and-reads"
											: auditPaths
												? "audit-log-panel-and-reads"
												: botPolicy
													? "bot-policy-panel-and-list"
													: dataReceivers
														? "data-receivers-panel-and-list"
														: loadBalancerReads
															? "http-load-balancer-list-and-reads"
															: "destination-marker",
			(snapshot, route) => {
				if (defaultView && route !== path && route !== csdScope?.landing)
					return checkedDefaultView(route, snapshot);
				const monitorLandingNamespace = httpMonitorNamespace && httpMonitorViewNamespace(route);
				if (monitorLandingNamespace && monitorLandingNamespace !== httpMonitorNamespace)
					return (
						httpMonitorDefaultNamespaceBoundary(route) &&
						snapshot.breadcrumbs.at(-1) === "HTTP Monitors" &&
						snapshot.breadcrumbs.includes("default")
					);
				if (
					namespaceNotFound(route) ||
					terminalView(snapshot) !== undefined ||
					namespaceAlertDrawerBoundary(route, snapshot) ||
					botDetectionRuleDrawerBoundary(route, snapshot) ||
					cdnRequestsBoundary(route, snapshot)
				)
					return true;
				if (tcp && route === path) {
					if (tcp.refusedReports.length) return tcpPolicyBoundary(snapshot, route);
					if (tcp.view === "list" || tcp.view === "alerts")
						return (
							tcp.reads.every(read => inspectedReads.has(read)) &&
							(tcp.view === "list" ? snapshot.headings.includes("Distributed Apps") : snapshot.tcpAlertsVisible)
						);
				}
				if (siteMapDefaultNamespaceBoundary(route)) return true;
				if (csdDefaultNamespaceBoundary(route))
					return (
						snapshot.breadcrumbs.slice(-2).join("/") === "Client-Side Defense/Dashboard" &&
						snapshot.tableHeaders[0] === "Domain" &&
						snapshot.tableHeaders.includes("Domain Category")
					);
				const cdnLandingNamespace = cdnNamespace && cdnPerformanceNamespace(route);
				if (cdnRequestsScope && cdnRequestsPaths)
					return (
						route === path &&
						cdnRequestsObjectVerified &&
						snapshot.cdnPerformanceLoadBalancerVisible &&
						snapshot.tableHeaders.length === 12 &&
						[...snapshot.headings, ...snapshot.breadcrumbs].some(label =>
							label.includes(cdnRequestsScope.name),
						) &&
						cdnRequestsPaths.every(read => inspectedReads.has(read))
					);
				if (cdnLandingNamespace && cdnLandingNamespace !== cdnNamespace)
					return (
						cdnDefaultNamespaceBoundary(route) &&
						snapshot.breadcrumbs.at(-1) === "Performance" &&
						snapshot.headings.includes("Delivery Resources")
					);
				if (defaultBotPolicyRead && route === defaultPolicyLanding) return checkedDefaultBotPolicy(route, snapshot);
				if (defaultBotManagementView && route !== path) return checkedDefaultBotManagementView(route, snapshot);
				if (defaultBotSuggestValues && route === defaultBotInfrastructure)
					return checkedDefaultBotInfrastructure(route, snapshot);
				if (botInfrastructureSuggest && route === path)
					return refusedScopedReads.has(botInfrastructureSuggest) && hasMarker(snapshot, template, target, false);
				if (route === protectedApplicationDrawerPath || route === endpointPolicyDrawerPath)
					return hasMarker(snapshot, template, target, exactObjectRead);
				if (destination === path && strippedProtectedApplicationDrawer(route))
					return snapshot.botPolicyTableVisible;
				if (loadBalancerReads && loadBalancerList)
					return (
						route === path &&
						inspectedReads.has(loadBalancerList) &&
						loadBalancerReads.every(read => inspectedReads.has(read)) &&
						(snapshot.controls.some(control => comparable(control.label) === "add http load balancer") ||
							hasMarker(snapshot, template, target, exactObjectRead))
					);
				if (mcnDefaultView) {
					if (
						snapshot.loading ||
						route !== mcnLanding ||
						!snapshot.headings.includes("Multi-Cloud App Connect") ||
						snapshot.breadcrumbs.at(-1) !== mcnDefaultView.breadcrumb
					)
						return false;
					if (!mcnDefaultView.tab) return true;
					const selected = snapshot.controls.filter(control => control.role === "tab" && control.selected);
					if (selected.length !== 1) return false;
					// The Third-Party tab includes the Early Access badge and its tooltip.
					const label = comparable(selected[0]!.label.replace(/ EAfilters active This is in Early Access$/, ""));
					const tab = comparable(mcnDefaultView.tab);
					return label === tab || label === `${tab} ${tab}`;
				}
				if (path === cdnCacheRulesPath && template === cdnCacheRulesPath)
					return route === cdnCacheRulesPath && snapshot.breadcrumbs.at(-1) === "CDN Cache Rules";
				if (dataReceivers)
					return (
						route === dataReceiversPath &&
						inspectedReads.size > 0 &&
						snapshot.breadcrumbs.slice(-3).join("/") === "Data Intelligence/Manage/Data Receivers"
					);
				if (httpMonitorList && route === path && snapshot.httpMonitorEmptyState)
					return snapshot.breadcrumbs.at(-1) === "HTTP Monitors" && inspectedReads.has(httpMonitorList);
				if (billingRead && billingOverview)
					return (
						route === path &&
						inspectedReads.has(billingRead) &&
						hasMarker(snapshot, landingTemplate(route), target, exactObjectRead)
					);
				if (billingRead)
					return (
						billingUsageFeature(route) !== undefined &&
						(path === BILLING_USAGE_DETAILS || route === path) &&
						inspectedReads.has(billingRead) &&
						billingDetailsRead !== undefined &&
						inspectedReads.has(billingDetailsRead) &&
						[
							...snapshot.headings,
							...snapshot.breadcrumbs,
							...snapshot.controls.map(control => control.label),
						].some(label => comparable(label) === "usage details")
					);
				if (supportRead) return route === path && inspectedReads.has(supportRead);
				if (virtualInventory)
					return (
						route === virtualLanding &&
						(route !== virtualGraph || virtualGraphPaths?.every(read => inspectedReads.has(read)) === true) &&
						(!virtualMetricRead || inspectedReads.has(virtualMetricRead)) &&
						inspectedReads.has(virtualInventory) &&
						snapshot.controls.some(control => control.href && routePath(control.href, target) === virtualLanding)
					);
				if (securityView && httpSecurityPaths)
					return (
						route === securityView.landing &&
						snapshot.breadcrumbs.at(-1) === `HTTP Load Balancer: ${securityView.name}` &&
						httpSecurityPaths.every(
							read =>
								(read === monitoringHistory && !activeMonitoringHistory()) ||
								(read === suspiciousUserLogRead && missingSuspiciousSubjectNavigation === navigationId) ||
								inspectedReads.has(read),
						) &&
						(securityView.view === "app_firewall"
							? snapshot.headings.includes("API Classification")
							: requiredMonitoringTabs.every(tab =>
									snapshot.controls.some(
										control =>
											control.role === "tab" &&
											control.selected &&
											(control.label === tab || control.label === `${tab} ${tab}`),
									),
								))
					);
				if (dnsZoneLanding && dnsPaths)
					return (
						route === dnsZoneLanding &&
						dnsPaths.every(read => inspectedReads.has(read)) &&
						snapshot.breadcrumbs.slice(-3).join("/") === "DNS Management/Overview/DNS Zones" &&
						snapshot.headings.includes("DNS Zones") &&
						(dnsZoneLanding !== DNS_SECONDARY_ZONES ||
							snapshot.controls.some(
								control => control.role === "tab" && control.selected && control.label === "Secondary",
							))
					);
				if (dnsPaths)
					return (
						route === path &&
						!snapshot.loading &&
						dnsPaths.every(read => inspectedReads.has(read)) &&
						(path === DNS_PERFORMANCE_REQUESTS
							? snapshot.tableHeaders.join("/") ===
								"Time/RR Type/Response/Requested Record/Return Code/Client/Geolocation"
							: hasMarker(snapshot, landingTemplate(route), target, exactObjectRead))
					);
				if (transitReads)
					return (
						route === transitLanding &&
						inspectedReads.size === transitReads.length &&
						snapshot.breadcrumbs.slice(-3).join("/") === "Routed DDoS/Secure Backbone/Traffic Usage" &&
						snapshot.tableHeaders.join("/") === "Name/Outbound Traffic (bps)/Inbound Traffic (bps)"
					);
				if (routedDdos) {
					const breadcrumbs = snapshot.breadcrumbs.slice(-routedDdos.breadcrumbs.length);
					return (
						route === routedDdos.landing &&
						routedDdos.breadcrumbs.every((label, index) => breadcrumbs[index] === label) &&
						routedDdos.headings.every(heading => snapshot.headings.includes(heading))
					);
				}
				if (botCoverageNamespace)
					return (
						checkedBotCoveragePolicy(snapshot, route) ||
						(route === path && botCoverageInventory?.empty === true && snapshot.botCoverageNoApplications)
					);
				if (
					destination === historyPath &&
					alertsAggregation &&
					(page.url() !== proxy.origin + prefix + historyPath ||
						!inspectedReads.has(alertsAggregation) ||
						(verifyHistoryTab &&
							!snapshot.controls.some(
								control =>
									control.role === "tab" &&
									control.selected &&
									["all alerts", "all alerts all alerts", "all"].includes(comparable(control.label)),
							)))
				)
					return false;
				if (csdList) {
					const selected = snapshot.controls.filter(
						control =>
							control.role === "tab" &&
							control.selected &&
							(control.label === csdList.label || control.label === `${csdList.label} ${csdList.label}`),
					);
					return route === path && selected.length === 1 && inspectedReads.has(csdList.read);
				}
				if (csdScope && csdRead)
					return (
						route === csdScope.landing &&
						inspectedReads.has(csdRead) &&
						(csdScope.dashboard
							? hasMarker(snapshot, landingTemplate(route), target, exactObjectRead)
							: [...snapshot.headings, ...snapshot.breadcrumbs].includes(csdScope.marker))
					);
				if (waapPaths && waapScope) {
					if (route !== path || inspectedReads.size !== waapPaths.length) return false;
					if (waapScope.report === "malicious-users") return snapshot.maliciousUsersVisible;
					if (waapScope.markers.length)
						return waapScope.markers.every(marker => snapshot.headings.includes(marker));
					return hasMarker(snapshot, landingTemplate(route), target, exactObjectRead);
				}
				if (defaultBotAuditView && route !== path) return checkedDefaultBotAuditView(route, snapshot);
				if (auditPaths && auditScope) {
					return (
						route === path &&
						!snapshot.loading &&
						(auditScope.kind === "events"
							? snapshot.tableHeaders.join("/") ===
								"Time/Namespace/Resource Type/Resource/Event Type/Description/User"
							: snapshot.auditLogsVisible) &&
						inspectedReads.size === auditPaths.length &&
						snapshot.controls.some(
							control => control.label.toLowerCase().replace(/^last /, "") === auditScope.range,
						) &&
						(!auditScope.filtered || snapshot.auditFilterRestored)
					);
				}
				if (distributedView)
					return (
						route === distributedView.landing &&
						snapshot.distributedAppsViewVisible === true &&
						distributedView.reads.every(read => inspectedReads.has(read) || unavailableGraphPaths.has(read))
					);
				if (accessLogPaths)
					return route === path && snapshot.accessLogsVisible && inspectedReads.size === accessLogPaths.length;
				if (atiReads)
					return (
						route === path &&
						atiReads.every(read => inspectedReads.has(read)) &&
						hasMarker(snapshot, template, target, exactObjectRead)
					);
				if (allMonitors === path)
					return (
						route === path && snapshot.controls.some(control => control.selected && isAllMonitorsTab(control))
					);
				if (botDefenseRead)
					return (
						route === path &&
						inspectedReads.has(botDefenseRead.path) &&
						snapshot.breadcrumbs.at(-1) === botDefenseRead.marker &&
						snapshot.headings.includes("Bot and Risk Management")
					);
				if (botReportRead)
					return (
						route === path &&
						inspectedReads.has(botReportRead) &&
						hasMarker(snapshot, template, target, exactObjectRead)
					);
				if (botPolicy) {
					if (recoverBotPolicyScope && destination === path && route === defaultPolicyLanding)
						return snapshot.botPolicyTableVisible;
					return (
						route === botPolicy.landing &&
						inspectedReads.has(botPolicy.read) &&
						(botPolicy.detection ? snapshot.botDetectionRulesVisible : snapshot.botPolicyTableVisible)
					);
				}
				if (botDeploymentListPath)
					return (
						route === path &&
						inspectedReads.has(botDeploymentListPath) &&
						snapshot.tableHeaders.length === botDeploymentStatusHeaders.length &&
						botDeploymentStatusHeaders.every((label, index) => snapshot.tableHeaders[index] === label)
					);
				return hasMarker(
					snapshot,
					landingTemplate(route),
					target,
					exactObjectRead,
					graphPaths ? inspectedReads.size === graphPaths.length : undefined,
				);
			},
		);
		const finalPath = landing();
		if (!finalPath) return { outcome: "policy-blocked" } as const;
		if (!current) {
			const observed = readiness.at(-1)?.observed;
			bootstrapScriptFailure = Boolean(
				navigationScriptFailure &&
					observed &&
					!observed.headings.length &&
					!observed.breadcrumbs.length &&
					!observed.tableHeaders.length,
			);
			return {
				outcome: target.subject && !bootstrapScriptFailure ? "subject-unconfirmed" : "inconclusive",
			} as const;
		}
		if (
			distributedView &&
			finalPath === distributedView.landing &&
			distributedView.reads.some(read => !inspectedReads.has(read) && unavailableGraphPaths.has(read))
		)
			return {
				outcome: "unavailable",
				landing: distributedView.landing,
				distributedAppsGraphBoundary: true,
				current,
			} as const;
		if (namespaceNotFound(finalPath)) return { outcome: "unavailable", current } as const;
		if (
			suspiciousUserLogRead &&
			finalPath === securityView?.landing &&
			missingSuspiciousSubjectNavigation === navigationId &&
			!inspectedReads.has(suspiciousUserLogRead)
		)
			return { outcome: "policy-blocked", landing: template, current } as const;
		if (cdnRequestsBoundary(finalPath, current))
			return {
				outcome: "unavailable",
				landing: template,
				cdnRequestsConfigurationBoundary: true,
				current,
			} as const;
		if (botDetectionRuleDrawerBoundary(finalPath, current))
			return {
				outcome: "unavailable",
				landing: template,
				botDetectionRuleDrawerBoundary: true,
				current,
			} as const;
		if (namespaceAlertDrawerBoundary(finalPath, current))
			return {
				outcome: "unavailable",
				landing: template,
				namespaceAlertPolicyDrawerBoundary: true,
				current,
			} as const;
		if (tcpPolicyBoundary(current, finalPath))
			return { outcome: "policy-blocked", landing: template, tcpReportPolicyBoundary: true, current } as const;
		if (httpMonitorDefaultNamespaceBoundary(finalPath))
			return {
				outcome: "unavailable",
				landing: defaultHttpMonitorDashboard,
				httpMonitorDefaultNamespaceBoundary: true,
				current,
			} as const;
		if (siteMapDefaultNamespaceBoundary(finalPath))
			return {
				outcome: "unavailable",
				landing: defaultSiteMap,
				siteMapDefaultNamespaceBoundary: true,
				current,
			} as const;
		if (csdDefaultNamespaceBoundary(finalPath))
			return {
				outcome: "unavailable",
				landing: defaultCsdDashboard,
				csdDefaultNamespaceBoundary: true,
				current,
			} as const;
		if (cdnDefaultNamespaceBoundary(finalPath))
			return {
				outcome: "unavailable",
				landing: defaultCdnPerformance,
				cdnDefaultNamespaceBoundary: true,
				current,
			} as const;

		if (
			requestSummaryTruncated &&
			((defaultBotPolicyRead && finalPath === defaultPolicyLanding) ||
				(defaultBotSuggestValues && finalPath === defaultBotInfrastructure))
		)
			return { outcome: "inconclusive" } as const;
		if (checkedDefaultBotInfrastructure(finalPath, current))
			return {
				outcome: "unavailable",
				landing: defaultBotInfrastructure,
				botDefaultNamespaceBoundary: true,
				current,
			} as const;
		if (defaultView && defaultViewLanding && checkedDefaultView(finalPath, current))
			return {
				outcome: "unavailable",
				landing: defaultViewLanding,
				[defaultView.boundary]: true,
				current,
			} as const;
		if (checkedDefaultBotAuditView(finalPath, current))
			return {
				outcome: "unavailable",
				landing: defaultBotAuditView,
				botDefaultNamespaceBoundary: true,
				current,
			} as const;
		if (checkedDefaultBotManagementView(finalPath, current))
			return {
				outcome: "unavailable",
				landing: defaultBotManagementView,
				botDefaultNamespaceBoundary: true,
				current,
			} as const;
		if (checkedDefaultBotPolicy(finalPath, current))
			return destination === botPolicy?.landing || botDeploymentNamespace === "system"
				? ({
						outcome: "unavailable",
						landing: defaultPolicyLanding,
						botDefaultNamespaceBoundary: true,
						current,
					} as const)
				: ({ outcome: "redirect", landing: defaultPolicyLanding, current } as const);

		const terminal = terminalView(current);
		if (
			terminal &&
			(finalPath === protectedApplicationDrawerPath ||
				finalPath === endpointPolicyDrawerPath ||
				strippedProtectedApplicationDrawer(finalPath))
		)
			return { outcome: terminal, current } as const;
		const normalized = landingTemplate(finalPath);
		if (normalized !== template) {
			const foreignPolicyLanding =
				recoverBotPolicyScope && destination === path && finalPath === defaultPolicyLanding;
			if (!foreignPolicyLanding && !strippedProtectedApplicationDrawer(finalPath))
				add({ template: normalized, path: finalPath });
			return { outcome: "redirect", landing: normalized, current } as const;
		}
		if (terminal) return { outcome: terminal, current } as const;
		if (httpMonitorNamespace && finalPath === path && current.httpMonitorEmptyState) {
			httpMonitorInventory ??= readScopedInventory(target, httpMonitorNamespace, httpMonitorCollection);
			const evidence = await httpMonitorInventory;
			if (evidence?.status === 429) {
				record({ method: "GET", resource: "fetch", status: 429, retryAfter: evidence.retryAfter });
				return { outcome: "rate-limited" } as const;
			}
			if (evidence?.status === 401 || evidence?.status === 403)
				return { outcome: "access-denied", current } as const;
			if (!evidence?.empty) return { outcome: "inconclusive" } as const;
			httpMonitorEmptyInventoryVerified = true;
		}
		if (checkedBotCoveragePolicy(current, finalPath))
			return { outcome: "policy-blocked", landing: template, botCoveragePolicyBoundary: true, current } as const;
		if (botCoverageInventory?.empty && current.botCoverageNoApplications)
			return { outcome: "fixture-unavailable", current } as const;
		if (botInfrastructureSuggest && finalPath === path)
			return requestSummaryTruncated
				? ({ outcome: "inconclusive" } as const)
				: ({ outcome: "page-rendered", botInfrastructureSuggestPolicyBoundary: true, current } as const);
		return { outcome: target.subject ? "subject-verified" : "page-rendered", current } as const;
	};

	// Managed support can send the Applications alias to the default namespace.
	// Reopen the canonical page in the requested namespace and qualify that list.
	const navigate = async (destination = path) => {
		const opened = await loadPage(destination);
		if (
			protectedApplicationDrawerPath &&
			destination === path &&
			opened.outcome === "redirect" &&
			strippedProtectedApplicationDrawer(landing())
		) {
			// The Applications alias discarded the drawer. Reapply its original
			// view and object binding on the canonical page in the requested namespace.
			return loadPage(protectedApplicationDrawerPath);
		}
		if (
			(!recoverBotPolicyScope && !systemBotPolicyFallback) ||
			destination !== path ||
			opened.outcome !== "redirect" ||
			landing() !== defaultPolicyLanding
		)
			return opened;
		if (!botPolicy || botPolicy.landing === path) return opened;
		const recovered = await loadPage(botPolicy.landing);
		if (recovered.outcome === "redirect" && inspectedReads.has(botPolicy.read)) botPolicyScopeRecoveries++;
		return recovered;
	};

	const activate = async (choice: Control, before: Structure, trail: Branch) => {
		if (!choice.action || noAction.test(choice.label) || (choice.href && !routePath(choice.href, target)))
			return undefined;
		const from = landing();
		const started = performance.now();
		action = JSON.stringify(trail.map(({ control }) => control.label));
		responseEvidenceKey = trail.at(-1)!.key;
		currentResponseGap = false;
		const actionBudget = target.timeout?.action ?? 15_000;
		const locateUntil = started + Math.min(actionBudget / 2, 5_000);
		let point: ControlPoint | undefined;
		let blockedControl: BlockedControl["blocked"] | undefined;
		let dismissedToast = false;
		const recoverToast = recoverRefusalToast("control");
		do {
			signal.throwIfAborted();
			if (landing() !== from || rateLimit()) break;
			try {
				const address = page.url();
				const activated = await inspect(cdp, target, choice);
				if (page.url() !== address || rateLimit()) break;
				await recoverToast("blocked" in activated ? activated.refusalToast : undefined, address);
				if ("blocked" in activated) {
					blockedControl = activated.blocked;
					if (activated.widerViewport && !widenedViewport && landing() === from && !rateLimit()) {
						signal.throwIfAborted();
						await page.setViewport(activated.widerViewport);
						widenedViewport = true;
						continue;
					}
					if (activated.dismissToast && !dismissedToast && landing() === from && !rateLimit()) {
						signal.throwIfAborted();
						dismissedToast = true;
						await page.mouse.click(activated.dismissToast.x, activated.dismissToast.y);
					}
				}
				if ("x" in activated) {
					point = activated;
					break;
				}
			} catch (error) {
				if (!/context|frame|navigat/i.test(String(error))) throw error;
			}
			await poll(locateUntil);
		} while (performance.now() < locateUntil);
		if (!point) {
			readiness.push({
				action,
				signal: "unique-visible-control",
				blockedControl,
				elapsedMs: Math.round(performance.now() - started),
				settled: false,
				pendingRequests: [...new Set([...pending].map(request => request.resourceType()))].sort(),
			});
			return undefined;
		}
		choice = point.control;
		if (choice.action === "hover") await page.mouse.move(point.x, point.y);
		else await page.mouse.click(point.x, point.y);
		const wanted =
			choice.action === "page" ? "changed-table" : choice.action === "select" ? "selected-panel" : "open-flyout";
		return waitFor(
			started,
			actionBudget,
			wanted,
			(snapshot, route) => {
				const settledAction = actionSignal(choice, before, snapshot);
				if (route === from)
					return (
						settledAction &&
						(!monitoringHistory || !activeMonitoringHistory() || inspectedReads.has(monitoringHistory))
					);
				return (
					(choice.action === "select" && settledAction) ||
					terminalView(snapshot) !== undefined ||
					hasMarker(snapshot, catalog.normalize(route), target, false)
				);
			},
			choice,
		);
	};

	const saveProgress = async () => {
		signal.throwIfAborted();
		progress.controls = [...controls.values()];
		progress.responseGaps = [...responseGaps];
		await target.onProgress?.(progress, [...discovered.values()]);
	};
	const queueSiblingTab = (control: Control) => {
		if (control.role !== "tab" || control.action !== "select") return false;
		const linked = control.href ? routePath(control.href, target) : undefined;
		let destination = dnsZoneLanding ? dnsZoneSibling(dnsZoneLanding, control.label) : undefined;
		if (securityView?.view.startsWith("security_analytics/")) {
			const tab = comparable(control.label);
			if (tab === "events" || tab === "incidents") {
				destination = securityView.landing.replace(/\/(?:events|incidents)$/, "/" + tab);
				if (destination === securityView.landing) return false;
			}
		}
		if (cdnRequestsScope && /^dashboard(?: dashboard)?$/.test(comparable(control.label)))
			destination = path.slice(0, -"/requests".length) + "/dashboard";
		if (virtualSite && virtualSite.namespace !== "default") {
			const view = virtualSiteTabSubview(comparable(control.label));
			if (view) destination = virtualSite.base + "/" + view;
			if (destination === virtualLanding) return false;
		}
		if (!destination || (control.href && linked !== destination)) return false;
		add({ template: catalog.normalize(destination), path: destination });
		return true;
	};
	const done = new Set(progress.done);
	const queued = new Set(progress.pending.map(branch => branch.at(-1)!.key));
	const enqueue = (current: Structure, trail: Branch, before?: Structure) => {
		const branches: Branch[] = [];
		if (
			current.pageRange &&
			current.pageRange.last < current.pageRange.total &&
			!current.controls.some(control => control.action === "page")
		)
			paginationGaps.add("next-control-unavailable");
		for (const control of current.controls) {
			if (!control.action || noAction.test(control.label)) continue;
			if (queueSiblingTab(control)) continue;
			const destination = control.href && routePath(control.href, target);
			if (control.href && (!destination || (securityView && control.role === "tab" && destination !== path)))
				continue;
			// The link is recorded by collect and surveyed with the destination's proxy.
			// Reopening the page can change the first-page fingerprint or unread count.
			// Keep the saved traversal of either top-level control.
			if (
				!before &&
				(control.action === "page" || control.notificationToggle) &&
				progress.pending.some(branch => {
					const saved = branch[0]?.control;
					if (saved?.action !== control.action) return false;
					return control.notificationToggle
						? locateControl(current.controls, saved, controlIdentity) === control
						: sameControl(saved, control);
				})
			)
				continue;
			const prior = before && locateControl(before.controls, control, controlIdentity);
			const previousAction = trail.at(-1)?.control.action;
			// Reuse a pager after a verified page change and revisit tabs that became
			// actionable when another tab was selected. Existing ambient controls
			// stay in their own branches when a dialog or table changes.
			const continuesPaging = control.action === "page" && previousAction === "page";
			const switchesTab = control.action === "select" && previousAction === "select" && prior?.selected;
			if (prior && !continuesPaging && !switchesTab) continue;
			const key = JSON.stringify([
				controlKey(control),
				control.action === "page" ? current.tableState : undefined,
				trail
					.filter(step => step.control.action === "expand" || step.control.action === "hover")
					.map(step => controlKey(step.control)),
			]);
			if (queued.has(key) || done.has(key)) continue;
			queued.add(key);
			branches.push([...trail, { control, key }]);
		}
		progress.pending.unshift(...branches);
	};

	page.on("request", track);
	page.on("requestfinished", completed);
	page.on("response", response);
	page.on("requestfailed", failed);
	try {
		if (!consolePageLink(proxy.origin + prefix + path, proxy.origin, prefix, "survey"))
			return finish({ outcome: "policy-blocked" });
		if (cdnRequestsScope) {
			const context = target.inventoryContext;
			if (
				!context?.client.readCdnDistributionInventory ||
				cdnRequestsScope.namespace !== target.subject?.namespace ||
				cdnRequestsScope.name !== target.subject?.name
			)
				return finish({ outcome: "subject-unconfirmed" });
			const { namespace, name } = cdnRequestsScope;
			const detail = await context.client.readCdnDistributionInventory(namespace, signal, name);
			if (detail.status === 429) {
				record({ method: "GET", resource: "fetch", status: 429, retryAfter: detail.retryAfter });
				return finish({ outcome: "rate-limited" });
			}
			if (detail.status === 401 || detail.status === 403) return finish({ outcome: "access-denied" });
			if (!namedInventoryItem(detail, { namespace, tenant: context.tenant, tenantId: context.tenantId }, name))
				return finish({ outcome: "subject-unconfirmed" });
			cdnRequestsObjectVerified = true;
		}
		let { current: initial, ...result } = await navigate();
		if (!initial) return finish(result);
		collect(initial, []);
		if (result.outcome === "page-rendered" && alertsHistory?.verifyOnOpen && path !== alertsHistory.landing) {
			const history = await navigate(alertsHistory.landing);
			if (history.outcome !== "page-rendered" || !history.current)
				return finish({ outcome: "inconclusive" }, "pending");
			collect(history.current, []);
			if (target.discover !== false) {
				const restored = await navigate();
				if (restored.outcome !== result.outcome || !restored.current)
					return finish({ outcome: "inconclusive" }, "pending");
				initial = restored.current;
			}
		}
		if (
			result.outcome === "page-rendered" &&
			target.discover === false &&
			allMonitors &&
			path !== allMonitors &&
			!httpMonitorEmptyInventoryVerified
		) {
			const tabs = initial.controls.filter(control => control.action === "select" && isAllMonitorsTab(control));
			const tab = tabs.length === 1 ? tabs[0] : undefined;
			const selected = tab && (await activate(tab, initial, [{ control: tab, key: controlKey(tab) }]));
			if (!selected || landing() !== allMonitors) return finish({ outcome: "inconclusive" }, "pending");
			collect(selected, []);
		}
		if ((result.outcome !== "page-rendered" && result.outcome !== "subject-verified") || target.discover === false)
			return finish(result, "complete");

		if (
			dnsZoneLanding ||
			cdnRequestsScope ||
			securityView?.view.startsWith("security_analytics/") ||
			(virtualSite && virtualSite.namespace !== "default")
		)
			progress.pending = progress.pending.filter(branch => !branch.some(({ control }) => queueSiblingTab(control)));
		let current = initial;
		let trail: Branch = [];
		let steps = 0;
		let pages = 0;
		const pagingBudget = target.maxPages ?? pageLimit;
		const controlBudget = controlLimit + Math.max(0, pagingBudget - pageLimit);
		let needsRestore = false;
		const deferred: Branch[] = [];
		enqueue(current, trail);
		await saveProgress();
		while (progress.pending.length && steps < controlBudget && !rateLimit()) {
			const branch = progress.pending[0]!;
			const step = branch.at(-1)!;
			const parents = branch.slice(0, -1);
			if (
				!needsRestore &&
				!trail.length &&
				!parents.length &&
				step.control.notificationToggle &&
				current.notificationControlUnavailable &&
				landing() === path
			) {
				readiness.push({
					action: "Notifications",
					signal: "notification-control-unavailable",
					elapsedMs: 0,
					settled: true,
					pendingRequests: [],
				});
				progress.pending.shift();
				done.add(step.key);
				progress.done.push(step.key);
				await saveProgress();
				continue;
			}
			if (pages >= pagingBudget && branch.some(item => item.control.action === "page")) {
				paginationGaps.add("visit-budget");
				deferred.push(progress.pending.shift()!);
				continue;
			}
			let next: Structure | undefined;
			let before = current;
			if (
				!needsRestore &&
				landing() === path &&
				locateControl(current.controls, step.control, controlIdentity)?.action === step.control.action &&
				parents.length === trail.length &&
				parents.every((parent, index) => parent.key === trail[index]?.key)
			) {
				next = await activate(step.control, current, branch);
				steps++;
			} else {
				// Return to a known starting state before reopening a sibling branch.
				await page.goto("about:blank", { waitUntil: "domcontentloaded", signal });
				const restored = await navigate();
				next = restored.outcome === result.outcome ? restored.current : undefined;
				const replayed: Branch = [];
				for (const item of branch) {
					if (!next || rateLimit()) break;
					replayed.push(item);
					before = next;
					next = await activate(item.control, before, replayed);
				}
				steps++;
			}
			if (step.control.action === "page") pages++;
			progress.pending.shift();
			if (next && !rateLimit()) {
				needsRestore = false;
				done.add(step.key);
				await captureScreenshot("control-transition");
				progress.done.push(step.key);
				current = next;
				trail = branch;
				collect(next, branch, before);
				const after = landing();
				if (after && after !== path) add({ template: catalog.normalize(after), path: after });
				else enqueue(next, branch, before);
			} else {
				if (step.control.action === "page") paginationGaps.add("not-advanced");
				deferred.push(branch);
				// A click can change the UI even when its readiness signal never appears.
				needsRestore = true;
			}
			// Include deferred branches in the durable checkpoint before more interaction.
			progress.pending.push(...deferred);
			await saveProgress();
			progress.pending.length -= deferred.length;
		}
		progress.pending.push(...deferred);
		if (
			steps >= controlBudget &&
			progress.pending.some(branch => branch.some(item => item.control.action === "page"))
		)
			paginationGaps.add("visit-budget");
		await saveProgress();
		if (cdnRequestsScope && !rateLimit() && landing() !== path) {
			const restored = await navigate();
			if (restored.outcome !== "subject-verified") return finish({ outcome: "subject-unconfirmed" }, "pending");
		}
		if (
			securityView?.view === "ddos" &&
			!rateLimit() &&
			page.url() !== proxy.origin + prefix + securityView.landing
		) {
			const restored = await navigate();
			if (restored.outcome !== result.outcome || page.url() !== proxy.origin + prefix + securityView.landing)
				return finish({ outcome: "subject-unconfirmed" }, "pending");
		}
		if (mcnDefaultView && !rateLimit() && landing() !== mcnLanding) {
			const restored = await navigate();
			if (restored.outcome !== result.outcome || landing() !== mcnLanding)
				return finish({ outcome: "inconclusive" }, "pending");
		}
		return finish(result, progress.pending.length || paginationGaps.size ? "pending" : "complete");
	} catch {
		signal.throwIfAborted();
		if (!readiness.length) {
			readiness.push({
				action,
				signal: "navigation",
				elapsedMs: target.timeout?.navigation ?? 30_000,
				settled: false,
				pendingRequests: [...new Set([...pending].map(request => request.resourceType()))],
			});
		}
		return finish({ outcome: "inconclusive" }, progress.pending.length ? "pending" : "unavailable");
	} finally {
		collecting = false;
		unobserve?.();
		page.off("request", track);
		page.off("requestfinished", completed);
		page.off("response", response);
		page.off("requestfailed", failed);
		await cdp.detach().catch(() => {});
	}
}
