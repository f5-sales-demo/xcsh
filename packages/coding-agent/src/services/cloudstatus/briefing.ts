import type { Settings } from "../../config/settings";
import { type ContextExecutionSnapshot, isUnchangedConsoleExecution } from "../context-execution";
import { joinRegionalEdges, type RegionalEdgeEnrichment, readRegionalEdges } from "../regional-edges";
import {
	findComponents,
	findNotices,
	historyFeeds,
	isF5Statuspage,
	type StatusBriefing,
	type StatusNotice,
	type StatuspageClient,
} from "../statuspage/statuspage";
import { cloudstatusOutagesOnly, selectCloudstatusEvidence } from "./anomalies";

export const statusOperations = [
	"briefing",
	"status",
	"components",
	"incidents",
	"maintenance",
	"search",
	"history",
	"uptime",
] as const;
export type StatusOperation = (typeof statusOperations)[number];

export interface CloudstatusReport {
	type: "cloudstatus-briefing";
	operation: StatusOperation;
	query: string;
	briefing?: StatusBriefing;
	history?: StatusNotice[];
	historySources?: string[];
	enrichment?: RegionalEdgeEnrichment;
	warnings: string[];
	enrichmentPending?: boolean;
	outagesOnly?: boolean;
}

export function isCloudstatusReport(value: unknown): value is CloudstatusReport {
	return typeof value === "object" && value !== null && "type" in value && value.type === "cloudstatus-briefing";
}

export async function collectCloudstatus(
	client: StatuspageClient,
	operation: StatusOperation,
	query: string,
	options: {
		snapshot: ContextExecutionSnapshot;
		settings: Settings;
		signal?: AbortSignal;
		onPublic?: (report: CloudstatusReport) => void;
		readSites?: typeof readRegionalEdges;
		incidentQuestion?: string;
	},
): Promise<CloudstatusReport> {
	const { signal } = options;
	const report: CloudstatusReport = { type: "cloudstatus-briefing", operation, query, warnings: [] };
	const f5 = isF5Statuspage(client);
	const wantsSummary = operation !== "history";
	const wantsHistory = operation === "history" || operation === "search";
	const wantsSites = wantsSummary && ["status", "briefing", "components", "search", "uptime"].includes(operation);
	const currentContext = () => isUnchangedConsoleExecution(options.settings, options.snapshot);
	const enrichment =
		f5 && wantsSites && currentContext()
			? (options.readSites ?? readRegionalEdges)(options.snapshot, signal)?.then(
					sites => ({ sites }),
					() => ({ sites: undefined }),
				)
			: undefined;
	let allGroups: StatusBriefing["groups"] | undefined;
	const briefing = wantsSummary ? client.briefing(f5, signal) : undefined;
	const history = wantsHistory
		? Promise.allSettled(historyFeeds.map(([kind, path]) => client.feed(kind, path, signal)))
		: undefined;
	try {
		if (briefing) {
			try {
				report.briefing = await briefing;
				allGroups = report.briefing.groups;
				if (f5 && operation === "incidents" && options.incidentQuestion) {
					const topics = ["disruption"] as const;
					const evidence = selectCloudstatusEvidence(report.briefing, {}, topics, query, options.incidentQuestion);
					const ids = new Set(evidence.findings.map(finding => finding.id));
					report.outagesOnly = cloudstatusOutagesOnly(options.incidentQuestion, topics);
					report.briefing.incidents = report.briefing.incidents.filter(notice => ids.has(`notice:${notice.id}`));
					report.briefing.maintenance = [];
				}
				if (query) {
					if (["briefing", "components", "search", "uptime"].includes(operation))
						report.briefing.groups = findComponents(report.briefing.groups, query);
					if (operation === "search" || operation === "briefing")
						report.briefing.incidents = findNotices(report.briefing.incidents, query);
					if (operation === "search" || operation === "briefing" || operation === "maintenance")
						report.briefing.maintenance = findNotices(report.briefing.maintenance, query);
				}
			} catch {
				report.warnings.push("Public Statuspage summary unavailable.");
			}
		}
		signal?.throwIfAborted();
		if (report.briefing && (enrichment || history)) {
			options.onPublic?.({ ...report, warnings: [...report.warnings], enrichmentPending: Boolean(enrichment) });
		}
		if (history) {
			report.history = [];
			report.historySources = [];
			for (const [index, item] of (await history).entries()) {
				const [kind, path] = historyFeeds[index]!;
				if (item.status === "fulfilled") {
					report.history.push(...findNotices(item.value, query));
					report.historySources.push(client.url(path));
				} else report.warnings.push(`Public ${kind} history unavailable.`);
			}
		}
		if (report.briefing && enrichment) {
			const { sites } = await enrichment;
			if (!currentContext()) report.warnings.push("Regional Edge metadata discarded after context changed.");
			else if (sites) {
				const enrichment = joinRegionalEdges(allGroups ?? report.briefing.groups, sites);
				if (query && operation !== "briefing" && operation !== "status") {
					const ids = new Set(report.briefing.groups.flatMap(group => group.members.map(member => member.id)));
					enrichment.matched = Object.fromEntries(
						Object.entries(enrichment.matched).filter(([id]) => ids.has(id)),
					);
					enrichment.unmatched = [];
				}
				report.enrichment = enrichment;
			} else report.warnings.push("Regional Edge metadata unavailable for the active context.");
		}
		return report;
	} finally {
		signal?.throwIfAborted();
	}
}

export function cloudstatusNoticeSections(briefing: StatusBriefing, operation: StatusOperation, outagesOnly = false) {
	const overview = ["briefing", "status", "search", "uptime"].includes(operation);
	return [
		{
			key: "incidents",
			label: outagesOnly ? "Active Outage Notices" : "Current Incidents",
			items: briefing.incidents,
		},
		{ key: "maintenance", label: "Scheduled Maintenance", items: briefing.maintenance },
	].filter(({ key }) => overview || operation === key);
}

export function cloudstatusSummary(report: CloudstatusReport): string {
	const b = report.briefing;
	const op = report.operation;
	const lines: string[] = [];
	if (b) {
		lines.push(`${b.page} · ${b.status} · Observed ${b.observedAt}`);
		if (["briefing", "status", "components", "search", "uptime"].includes(op)) {
			for (const group of b.groups) {
				lines.push(`${group.name} · ${group.status}`);
				if (op === "components" || op === "search")
					lines.push(...group.members.map(component => `${component.name} · ${component.status}`));
			}
		}
		for (const { label, items } of cloudstatusNoticeSections(b, op, report.outagesOnly)) {
			if (items.length) lines.push(label, ...items.map(summarizeNotice));
		}
		lines.push(b.source);
	}
	if (report.history)
		lines.push(`Recent notice history · ${report.history.length}`, ...report.history.map(summarizeNotice));
	if (report.enrichment) {
		lines.push(`Active context · ${Object.keys(report.enrichment.matched).length} matched Regional Edges`);
	}
	lines.push(...report.warnings);
	return lines.join("\n");
}

function summarizeNotice(notice: StatusNotice): string {
	return [notice.name, notice.status, notice.start, notice.end, notice.link].filter(Boolean).join(" · ");
}
