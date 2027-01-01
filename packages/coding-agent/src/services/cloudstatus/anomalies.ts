import { isIP } from "node:net";
import { untilAborted } from "@f5-sales-demo/pi-utils";
import {
	currentFeeds,
	F5_STATUSPAGE,
	f5StatuspageSourceUrl,
	findComponents,
	historyFeeds,
	type StatusBriefing,
	type StatusNotice,
	type StatuspageClient,
} from "../statuspage/statuspage";

export const cloudstatusTopics = ["disruption", "recovery", "maintenance", "change"] as const;
export type CloudstatusTopic = (typeof cloudstatusTopics)[number];

type Feed = "history" | "activeMaintenance" | "upcomingMaintenance";
export type CloudstatusFeeds = Partial<Record<Feed, StatusNotice[]>>;

const noticeFeeds = {
	history: historyFeeds[0],
	activeMaintenance: currentFeeds[1],
	upcomingMaintenance: currentFeeds[2],
} as const;

export async function readCloudstatusFeeds(
	client: StatuspageClient,
	topics: readonly CloudstatusTopic[],
	signal: AbortSignal,
): Promise<CloudstatusFeeds> {
	const cancellation = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
	const feeds: CloudstatusFeeds = {};
	const names: Feed[] = [];
	if (topics.includes("recovery") || topics.includes("change")) names.push("history");
	if (topics.includes("maintenance") || topics.includes("change"))
		names.push("activeMaintenance", "upcomingMaintenance");
	await Promise.all(
		names.map(async name => {
			const [kind, path] = noticeFeeds[name];
			try {
				feeds[name] = await untilAborted(cancellation, () => client.feed(kind, path, cancellation));
			} catch {
				// The selector reports missing coverage alongside any available evidence.
			}
		}),
	);
	signal.throwIfAborted();
	return feeds;
}

export interface CloudstatusFinding {
	id: string;
	topic: CloudstatusTopic;
	status: string;
	scope: string;
	title?: string;
	start?: number;
	end?: number;
	source: string;
	excerpt?: { id: string; text: string; required?: boolean };
	snatSubnets?: { site: string; subnet: string }[];
}

export interface CloudstatusEvidence {
	findings: CloudstatusFinding[];
	coverage: string[];
}

const hour = 60 * 60 * 1000;
const recoveryStates = new Set(["resolved", "postmortem"]);
const activeStates = new Set(["investigating", "identified", "monitoring"]);
const componentDisruption = new Map([
	["degraded_performance", "Degraded performance"],
	["partial_outage", "Partial outage"],
	["major_outage", "Major outage"],
]);
const changeTitle =
	/\b(?:capacity expansion|maintenance pause|ip (?:address |subnet )?(?:change|migration)|(?:service |platform )?migration|decommission(?:ing)?|retirement|operational change)\b/i;

export function cloudstatusOutagesOnly(question: string, topics: readonly CloudstatusTopic[]): boolean {
	return (
		topics.length === 1 &&
		topics[0] === "disruption" &&
		/\boutages?\b/i.test(question) &&
		!/\b(?:incidents?|disruptions?|degrad(?:ed|ation))\b/i.test(question)
	);
}

function isOutageStatus(status: string | undefined): boolean {
	return status === "partial_outage" || status === "major_outage";
}

function publishedOutageTitle(name: string): boolean {
	return (
		/\boutages?\b/i.test(name) &&
		!/\b(?:informational|no|possible|potential|planned|prevented|resolved|restored)\b/i.test(name)
	);
}

function utcTime(value: string | undefined): number | undefined {
	if (!value || !/T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return;
	const time = Date.parse(value);
	return Number.isFinite(time) ? time : undefined;
}

function scheduleText(body: string): number | undefined {
	const match =
		/^(?:Go[- ]Live(?: Schedule)?|Effective(?: Date)?|Date):[ \t]*(\d{1,2}) ([A-Za-z]+),? (\d{4}),?(?: at)? (\d{2}):(\d{2}) UTC\b/im.exec(
			body,
		);
	if (!match) return;
	const [, day, month, year, hours, minutes] = match;
	const monthIndex = [
		"january",
		"february",
		"march",
		"april",
		"may",
		"june",
		"july",
		"august",
		"september",
		"october",
		"november",
		"december",
	].indexOf(month!.toLowerCase());
	if (monthIndex < 0) return;
	const time = new Date(Date.UTC(Number(year), monthIndex, Number(day), Number(hours), Number(minutes)));
	if (
		time.getUTCDate() === Number(day) &&
		time.getUTCMonth() === monthIndex &&
		time.getUTCHours() === Number(hours) &&
		time.getUTCMinutes() === Number(minutes)
	)
		return time.getTime();
}

function clean(value: string, max = 200): string {
	return value
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, max);
}

function noticeLink(notice: StatusNotice): string {
	const url = f5StatuspageSourceUrl(notice.link);
	if (url) return url;
	return /^[a-z0-9]{1,40}$/.test(notice.id) ? `${F5_STATUSPAGE}/incidents/${notice.id}` : F5_STATUSPAGE;
}

function resolveNoticeTime(notice: StatusNotice): number | undefined {
	return (
		utcTime(notice.end) ??
		notice.updates.reduce<number | undefined>((latest, update) => {
			const time = update.status === "resolved" ? utcTime(update.at) : undefined;
			return time === undefined ? latest : Math.max(latest ?? time, time);
		}, undefined)
	);
}

function siteName(component: string): string {
	return component.split(/\s*[(,]/, 1)[0] ?? "";
}

function publishedSnatSubnets(body: string, sites?: ReadonlySet<string>): CloudstatusFinding["snatSubnets"] {
	const heading = /^[ \t]*(?:The )?published SNAT (?:IP )?subnets(?: for [^\r\n:]+)?:[ \t]*\r?$/im.exec(body);
	if (!heading) return;
	const entries = new Map<string, { site: string; subnet: string }>();
	for (const line of body
		.slice(heading.index + heading[0].length)
		.trimStart()
		.split(/\r?\n/, 8)) {
		const row = /^([\p{L}][\p{L}\p{M}\d.'’ -]{0,63})[ \t]+IP Subnet:[ \t]+([a-f0-9:.]+)\/(\d{1,3})$/iu.exec(
			line.trim(),
		);
		if (!row) break;
		const [, site, address, prefix] = row;
		const key = site!.trim().toLowerCase();
		const family = isIP(address!);
		if (!family || Number(prefix) > (family === 4 ? 32 : 128) || (sites && !sites.has(key))) continue;
		const subnet = `${address}/${prefix}`;
		entries.set(`${key}:${subnet}`, { site: site!.trim(), subnet });
	}
	if (entries.size) return [...entries.values()];
}

function noticeExcerpt(notice: StatusNotice, topic: CloudstatusTopic): CloudstatusFinding["excerpt"] {
	if (topic === "change" && /\bcapacity expansion\b/i.test(notice.name)) {
		const action = notice.updates[0]?.body.match(
			/please review and update your firewall, proxy, and security policy allowlists before [A-Za-z]+ \d{1,2}, \d{4}, if you rely on source-IP-based filtering\./i,
		)?.[0];
		if (action) return { id: "action", text: action, required: true };
	}
	if (topic === "maintenance") {
		const impact =
			/\bImpact:[ \t]*(Brief Interruption|Config Propagation Delay|No Impact|Degraded Performance)\b/i.exec(
				notice.name,
			)?.[1];
		if (impact) return { id: "impact", text: `Published impact: ${impact}` };
	}
}

function includesWords(input: string, term: string): boolean {
	return ` ${input.toLowerCase().replace(/[^a-z0-9-]+/g, " ")} `.includes(
		" " +
			term
				.toLowerCase()
				.replace(/[^a-z0-9-]+/g, " ")
				.trim() +
			" ",
	);
}

/** Identify a service focus using names from the public component catalog. */
function serviceQuery(briefing: StatusBriefing, question: string): string {
	const names = briefing.groups.flatMap(group => [group, ...group.members]).map(component => component.name);
	return (
		names
			.flatMap(name => [name, ...name.matchAll(/\b(?:DNS|CDN|WAF|DDoS)\b/gi)].map(String))
			.filter(name => name.length >= 3 && includesWords(question, name))
			.sort((a, b) => b.length - a.length)[0] ?? ""
	);
}

export function selectCloudstatusEvidence(
	briefing: StatusBriefing | undefined,
	feeds: CloudstatusFeeds,
	topics: readonly CloudstatusTopic[],
	query: string,
	question: string,
): CloudstatusEvidence {
	const findings: CloudstatusFinding[] = [];
	const coverage = new Set<string>();
	const now = utcTime(briefing?.observedAt);
	if (!briefing || now === undefined) return { findings, coverage: ["F5’s public status summary is unavailable."] };

	const scopeQuery = query || serviceQuery(briefing, question);
	const outagesOnly = cloudstatusOutagesOnly(question, topics);
	const groups = scopeQuery ? findComponents(briefing.groups, scopeQuery) : briefing.groups;
	const scope = new Map(
		groups
			.flatMap(group => [
				...(!scopeQuery || group.name.toLowerCase().includes(scopeQuery.toLowerCase()) ? [group] : []),
				...group.members,
			])
			.filter(component => component.id)
			.map(component => [component.id, component.name]),
	);
	if (scopeQuery && !scope.size)
		return { findings, coverage: ["F5’s public component list did not identify the requested scope."] };

	const earliest = now - 72 * hour;
	const horizon = now + 30 * 24 * hour;
	if (topics.includes("recovery")) {
		if (!feeds.history) coverage.add("F5’s recent incident feed is unavailable.");
		else if (
			feeds.history.length >= 50 &&
			feeds.history.every(notice => (utcTime(notice.publishedAt) ?? Infinity) >= earliest)
		)
			coverage.add("F5’s bounded incident feed may omit part of the 72-hour recovery window.");
	}
	if (topics.includes("change") && !feeds.history)
		coverage.add("F5’s notice history is unavailable for checking upcoming changes.");
	if (
		(topics.includes("maintenance") || topics.includes("change")) &&
		(!feeds.activeMaintenance || !feeds.upcomingMaintenance)
	)
		coverage.add("F5’s active or upcoming maintenance feed is unavailable.");

	// The current snapshot takes precedence for status. Feed copies can supply missing updates.
	const notices = new Map<string, StatusNotice>();
	for (const notice of [
		...(feeds.history ?? []),
		...(feeds.upcomingMaintenance ?? []),
		...(feeds.activeMaintenance ?? []),
		...briefing.incidents,
		...briefing.maintenance,
	]) {
		const previous = notices.get(notice.id);
		notices.set(notice.id, {
			...notice,
			affectedIds: notice.affectedIds?.length ? notice.affectedIds : previous?.affectedIds,
			updates: notice.updates.length ? notice.updates : (previous?.updates ?? []),
		});
	}

	const currentIncidents = new Set(briefing.incidents.map(notice => notice.id));
	const scopedSites = scopeQuery ? new Set([...scope.values()].map(name => siteName(name).toLowerCase())) : undefined;
	const allComponents = new Map(
		briefing.groups.flatMap(group => [group, ...group.members]).map(item => [item.id, item]),
	);
	const represented = new Set<string>();
	for (const notice of notices.values()) {
		const ids = notice.affectedIds ?? [];
		const capacitySites = /\bcapacity expansion\b/i.test(notice.name)
			? ids.filter(id => {
					const city = siteName(allComponents.get(id)?.name ?? "");
					return city && includesWords(notice.name, city);
				})
			: [];
		let scopedIds = (capacitySites.length ? capacitySites : ids).filter(id => scope.has(id));
		if (
			(ids.length && !scopedIds.length) ||
			(scopeQuery && !scopedIds.length && !includesWords(notice.name, scopeQuery))
		)
			continue;
		if (outagesOnly && currentIncidents.has(notice.id)) {
			const outageIds = ids.filter(id => isOutageStatus(allComponents.get(id)?.status));
			const matchingOutages = scopedIds.filter(id => outageIds.includes(id));
			if (matchingOutages.length) scopedIds = matchingOutages;
			else if (
				outageIds.length ||
				!publishedOutageTitle(notice.name) ||
				(scopeQuery && !includesWords(notice.name, scopeQuery))
			)
				continue;
		}
		const names = [...new Set(scopedIds.map(id => clean(scope.get(id)!)))];
		const affectedScope = names.length
			? names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3} listed components` : "")
			: "Scope unspecified by F5";
		const isChange = changeTitle.test(notice.name);
		const start = utcTime(notice.start) ?? (isChange ? scheduleText(notice.updates[0]?.body ?? "") : undefined);
		const end = utcTime(notice.end);
		let item: Pick<CloudstatusFinding, "topic" | "status" | "start" | "end"> | undefined;
		if (isChange && !["resolved", "postmortem", "completed", "cancelled", "canceled"].includes(notice.status)) {
			if (start === undefined && topics.includes("change"))
				coverage.add("An F5 change notice has no confirmed UTC schedule.");
			if (start !== undefined && start <= horizon && (start >= now || (end !== undefined && end >= now)))
				item = { topic: "change", status: "Operational change", start, end };
		} else if (notice.kind === "maintenance") {
			if (["scheduled", "in_progress", "verifying"].includes(notice.status)) {
				const active = notice.status !== "scheduled";
				if (start === undefined && topics.includes("maintenance"))
					coverage.add("An F5 maintenance notice has no confirmed UTC start.");
				if (
					active ||
					(start !== undefined && start <= horizon && (start >= now || (end !== undefined && end >= now)))
				)
					item = {
						topic: "maintenance",
						status: active ? "Maintenance in progress" : "Scheduled maintenance",
						start,
						end,
					};
			}
		} else if (!isChange && recoveryStates.has(notice.status) && !["maintenance", "none"].includes(notice.impact)) {
			const resolved = resolveNoticeTime(notice);
			if (resolved === undefined && topics.includes("recovery") && (utcTime(notice.publishedAt) ?? 0) >= earliest)
				coverage.add("A recent F5 incident has no published resolution time.");
			if (resolved !== undefined && resolved >= earliest && resolved <= now)
				item = { topic: "recovery", status: "Recovered", end: resolved };
		} else if (
			!isChange &&
			currentIncidents.has(notice.id) &&
			activeStates.has(notice.status) &&
			!["maintenance", "none"].includes(notice.impact) &&
			!/^\s*informational\b/i.test(notice.name)
		) {
			item = {
				topic: "disruption",
				status: `Active incident (${notice.status})`,
				start: utcTime(notice.publishedAt),
			};
		}
		if (!item || !topics.includes(item.topic)) continue;
		if (item.topic === "disruption") for (const id of scopedIds) represented.add(id);
		findings.push({
			...item,
			id: `notice:${notice.id}`,
			title: clean(notice.name.replace(/^Informational:\s*/i, "")),
			scope: affectedScope,
			source: noticeLink(notice),
			excerpt: noticeExcerpt(notice, item.topic),
			snatSubnets:
				item.topic === "change" ? publishedSnatSubnets(notice.updates[0]?.body ?? "", scopedSites) : undefined,
		});
	}

	if (topics.includes("disruption")) {
		for (const group of groups) {
			const memberFindings = group.members.filter(member =>
				outagesOnly ? isOutageStatus(member.status) : componentDisruption.has(member.status),
			);
			for (const component of memberFindings.length ? memberFindings : [group]) {
				const status = componentDisruption.get(component.status);
				if (
					!status ||
					(outagesOnly && !isOutageStatus(component.status)) ||
					!scope.has(component.id) ||
					represented.has(component.id)
				)
					continue;
				findings.push({
					id: `component:${component.id}`,
					topic: "disruption",
					status,
					scope: clean(component.name) + (component === group ? " (group status)" : ""),
					source: F5_STATUSPAGE,
				});
			}
		}
		if (
			!scope.size ||
			groups.some(group => group.members.some(member => member.status === "unknown")) ||
			(!scopeQuery &&
				!findings.some(item => item.topic === "disruption") &&
				(outagesOnly ? ["major", "critical"] : ["minor", "major", "critical"]).includes(briefing.indicator))
		)
			coverage.add("F5’s public component evidence has incomplete disruption coverage.");
	}

	findings.sort(
		(a, b) =>
			Number(b.topic === "disruption") - Number(a.topic === "disruption") ||
			Number(Boolean(b.excerpt?.required)) - Number(Boolean(a.excerpt?.required)) ||
			cloudstatusTopics.indexOf(a.topic) - cloudstatusTopics.indexOf(b.topic) ||
			(a.topic === "recovery" ? (b.end ?? 0) - (a.end ?? 0) : (a.start ?? now) - (b.start ?? now)) ||
			a.id.localeCompare(b.id),
	);
	return { findings, coverage: [...coverage] };
}
