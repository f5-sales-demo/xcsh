import { readStreamCappedText } from "@f5-sales-demo/pi-utils";
import type { FetchFn } from "../xcsh-api-client";
import { parseUptime, parseUptimeCalendar, uptimeCalendarPages } from "./uptime";

export const F5_STATUSPAGE = "https://www.f5cloudstatus.com";
// Public Statuspage IDs for groups and components outside the Cloudstatus view.
const excludedF5ComponentIds = new Set([
	"8y7jmcrw2j49", // Silverline
	"jdk3t8pzpxb5", // Legacy Bot and Risk Management
	"zc2nqn005v06", // App Stack
]);
const f5LifecycleSuffix = /(?:\s+[-–—]\s+|\s+\()(?:legacy|deprecated|retired|decommissioned)\)?$/i;
const incidentStates = new Set(["resolved", "postmortem", "completed"]);
const timeoutMs = 15_000;
const maxBytes = 8 * 1024 * 1024;

export function object(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function list(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function requiredList(data: Record<string, unknown>, key: string): unknown[] {
	const value = data[key];
	if (!Array.isArray(value)) throw new Error(`Statuspage did not return a valid ${key} list.`);
	return value;
}

function webLink(value: unknown): string {
	const raw = text(value);
	const url = URL.canParse(raw) ? new URL(raw) : undefined;
	return url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";
}

export function f5StatuspageSourceUrl(value: string): string | undefined {
	const url = URL.canParse(value) ? new URL(value) : undefined;
	if (
		url?.protocol === "https:" &&
		!url.username &&
		!url.password &&
		(url.origin === F5_STATUSPAGE || url.origin === "https://stspg.io")
	)
		return url.href;
}

export interface StatusComponent {
	id: string;
	name: string;
	status: string;
	description: string;
	showcase?: boolean;
	startDate?: string;
}

export interface StatusGroup extends StatusComponent {
	members: StatusComponent[];
	regional: boolean;
}

function excludeF5Component(component: Pick<StatusComponent, "id" | "name">): boolean {
	const name = component.name.trim();
	return (
		excludedF5ComponentIds.has(component.id) || name.toLowerCase() === "app stack" || f5LifecycleSuffix.test(name)
	);
}

export function filterF5StatusGroups(groups: readonly StatusGroup[]): StatusGroup[] {
	return groups
		.filter(group => !excludeF5Component(group))
		.map(group => ({
			...group,
			members: group.members.filter(member => !excludeF5Component(member)),
		}));
}

export type NoticeKind = "incident" | "maintenance";

export interface StatusNotice {
	id: string;
	kind: NoticeKind;
	name: string;
	status: string;
	impact: string;
	publishedAt: string;
	start: string;
	end: string;
	link: string;
	affected: string[];
	affectedIds?: string[];
	updates: { at: string; body: string; status: string; affected: string[] }[];
}

export interface StatusBriefing {
	page: string;
	pageUpdatedAt: string;
	status: string;
	indicator: string;
	observedAt: string;
	source: string;
	groups: StatusGroup[];
	incidents: StatusNotice[];
	maintenance: StatusNotice[];
}

function component(raw: unknown): StatusComponent {
	const data = object(raw);
	return {
		id: text(data.id),
		name: text(data.name),
		status: text(data.status) || "unknown",
		description: text(data.description),
		showcase: data.showcase === true,
		startDate: text(data.start_date) || undefined,
	};
}

function groupComponents(raw: unknown[], f5: boolean): StatusGroup[] {
	const groups: StatusGroup[] = [];
	const byId = new Map<string, StatusGroup>();
	const memberIds = new Map<string, string[]>();
	const excludedGroups = new Set(f5 ? excludedF5ComponentIds : []);
	const excludedListedMembers = new Set<string>();
	const ungrouped: StatusGroup = {
		id: "",
		name: "Other services",
		status: "unknown",
		description: "",
		members: [],
		regional: false,
	};
	for (const item of raw) {
		const data = object(item);
		const info = component(data);
		if (!info.id || !info.name || data.group !== true) continue;
		if (f5 && excludeF5Component(info)) {
			excludedGroups.add(info.id);
			for (const id of list(data.components).map(text)) excludedListedMembers.add(id);
			continue;
		}
		const group = { ...info, members: [], regional: f5 && /\bPoPs$/i.test(info.name) };
		groups.push(group);
		byId.set(info.id, group);
		memberIds.set(info.id, list(data.components).map(text));
	}
	for (const item of raw) {
		const data = object(item);
		const info = component(data);
		if (!info.id || !info.name || data.group === true) continue;
		const parent = text(data.group_id);
		if (
			f5 &&
			(excludeF5Component(info) || excludedGroups.has(parent) || (!parent && excludedListedMembers.has(info.id)))
		)
			continue;
		const group = byId.get(parent) ?? ungrouped;
		group.members.push(info);
	}
	for (const group of groups) {
		const order = memberIds.get(group.id) ?? [];
		const own = new Map(group.members.map(member => [member.id, member]));
		const ordered = order.flatMap(id => {
			const member = own.get(id);
			own.delete(id);
			return member ? [member] : [];
		});
		group.members = [...ordered, ...own.values()];
	}
	if (ungrouped.members.length) groups.push(ungrouped);
	return groups;
}

function notice(raw: unknown, kind: NoticeKind): StatusNotice {
	const data = object(raw);
	const id = text(data.id);
	const name = text(data.name);
	const status = text(data.status);
	if (!id || !name || !status) throw new Error("Statuspage returned an invalid notice.");
	return {
		id,
		kind,
		name,
		status,
		impact: text(data.impact),
		publishedAt: text(data.created_at),
		start: text(data.scheduled_for),
		end: text(data.scheduled_until ?? data.resolved_at),
		link: webLink(data.shortlink),
		affectedIds: [
			...new Set(
				[
					...list(data.components).map(item => text(object(item).id)),
					...list(data.incident_updates).flatMap(item =>
						list(object(item).affected_components).map(affected => text(object(affected).code)),
					),
				].filter(Boolean),
			),
		],
		affected: list(data.components).map(item => {
			const value = component(item);
			return [value.name, value.status].filter(Boolean).join(" · ");
		}),
		updates: list(data.incident_updates).map(raw => {
			const update = object(raw);
			return {
				at: text(update.display_at ?? update.created_at),
				body: text(update.body),
				status: text(update.status),
				affected: list(update.affected_components).map(raw => {
					const affected = object(raw);
					return [text(affected.name ?? affected.code), text(affected.new_status)].filter(Boolean).join(" · ");
				}),
			};
		}),
	};
}

function notices(data: Record<string, unknown>, kind: NoticeKind): StatusNotice[] {
	return requiredList(data, kind === "incident" ? "incidents" : "scheduled_maintenances").map(raw =>
		notice(raw, kind),
	);
}

export function briefingFromSummary(
	body: unknown,
	source: string,
	now: number,
	f5: boolean,
	activeOnly = true,
): StatusBriefing {
	const data = object(body);
	const page = object(data.page);
	const status = object(data.status);
	if (!text(page.name) || !text(status.description)) throw new Error("Statuspage returned an invalid summary.");
	return {
		page: text(page.name),
		pageUpdatedAt: text(page.updated_at),
		status: text(status.description),
		indicator: text(status.indicator),
		observedAt: new Date(now).toISOString(),
		source,
		groups: groupComponents(requiredList(data, "components"), f5),
		incidents: notices(data, "incident").filter(n => !activeOnly || !incidentStates.has(n.status)),
		maintenance: notices(data, "maintenance").filter(
			n =>
				!activeOnly ||
				n.status === "in_progress" ||
				n.status === "verifying" ||
				(n.status === "scheduled" && (!Number.isFinite(Date.parse(n.end)) || Date.parse(n.end) > now)),
		),
	};
}

export const historyFeeds = [
	["incident", "incidents.json"],
	["maintenance", "scheduled-maintenances.json"],
] as const;

export const currentFeeds = [
	["incident", "incidents/unresolved.json"],
	["maintenance", "scheduled-maintenances/active.json"],
	["maintenance", "scheduled-maintenances/upcoming.json"],
] as const;

export class StatuspageClient {
	readonly base: string;

	constructor(
		override = F5_STATUSPAGE,
		private readonly options: { fetch?: FetchFn; now?: () => number } = {},
	) {
		const url = webLink(override);
		if (!url) throw new Error("STATUSPAGE_URL must be a public HTTP(S) status-page URL.");
		const parsed = new URL(url);
		if (parsed.search || parsed.hash) throw new Error("STATUSPAGE_URL must omit query and fragment.");
		this.base = parsed.href.replace(/\/+$/, "");
	}

	url(feed: string): string {
		return `${this.base}/api/v2/${feed}`;
	}

	async #read(url: string, signal?: AbortSignal, allowMissing = false): Promise<unknown> {
		const bound = AbortSignal.timeout(timeoutMs);
		const combined = signal ? AbortSignal.any([signal, bound]) : bound;
		const response = await (this.options.fetch ?? fetch)(url, {
			headers: { Accept: "application/json" },
			redirect: "error",
			signal: combined,
		});
		if (!response.ok || !response.body) {
			await response.body?.cancel().catch(() => {});
			if (allowMissing && response.status === 404) return;
			throw new Error(`Statuspage request unavailable (HTTP ${response.status}).`);
		}
		const json = await readStreamCappedText(response.body, { maxBytes, signal: combined });
		return JSON.parse(json);
	}

	async briefing(f5: boolean, signal?: AbortSignal): Promise<StatusBriefing> {
		const feed = "summary.json";
		const body = await this.#read(this.url(feed), signal);
		return briefingFromSummary(body, this.url(feed), (this.options.now ?? Date.now)(), f5);
	}

	async regionalEdgeGroups(signal?: AbortSignal): Promise<StatusGroup[]> {
		const body = await this.#read(this.url("components.json"), signal);
		return groupComponents(requiredList(object(body), "components"), true).filter(group => group.regional);
	}

	async uptime(groups: readonly StatusGroup[], signal?: AbortSignal) {
		if (!isF5Statuspage(this)) return {};
		// The site derives group availability from its showcased children.
		const eligible = filterF5StatusGroups(groups).filter(
			group => group.showcase || group.members.some(member => member.showcase),
		);
		const ids = eligible
			.flatMap(group =>
				group.id ? [group.id] : group.members.filter(member => member.showcase).map(member => member.id),
			)
			.filter(id => /^[a-z0-9]{1,40}$/.test(id))
			.slice(0, 60);
		if (!ids.length) return {};
		const components = eligible.flatMap(group => [group, ...group.members.filter(item => item.showcase)]);
		const url = new URL("/uptime_showcase", this.base);
		url.searchParams.set("components", ids.join(","));
		const timelines = parseUptime(
			await this.#read(url.href, signal),
			new Set(components.map(component => component.id)),
		);
		for (const component of components) {
			const timeline = timelines[component.id];
			if (timeline && component.startDate && /^\d{4}-\d{2}-\d{2}$/.test(component.startDate))
				timeline.startDate ??= component.startDate;
		}
		return timelines;
	}

	async uptimeCalendar(componentId: string, page: number, signal?: AbortSignal) {
		if (
			!isF5Statuspage(this) ||
			!/^[a-z0-9]{1,40}$/.test(componentId) ||
			excludedF5ComponentIds.has(componentId) ||
			!Number.isInteger(page) ||
			page < 1 ||
			page > uptimeCalendarPages
		)
			throw new Error("Invalid F5 uptime calendar selection.");
		const url = new URL(`/uptime/${componentId}`, this.base);
		if (page > 1) url.searchParams.set("page", String(page));
		return parseUptimeCalendar(await this.#read(url.href, signal), componentId);
	}

	async feed(kind: NoticeKind, feed: string, signal?: AbortSignal): Promise<StatusNotice[]> {
		return notices(object(await this.#read(this.url(feed), signal)), kind);
	}

	async relatedNotice(id: string, signal?: AbortSignal): Promise<StatusNotice> {
		if (!/^[a-z0-9]{1,40}$/.test(id)) throw new Error("Invalid Statuspage notice ID.");
		for (const [kind, endpoint, key] of [
			["incident", "incidents", "incident"],
			["maintenance", "scheduled-maintenances", "scheduled_maintenance"],
		] as const) {
			const data = await this.#read(this.url(`${endpoint}/${id}.json`), signal, true);
			if (data === undefined) continue;
			const result = notice(object(data)[key], kind);
			if (result.id !== id) throw new Error("Statuspage returned a different notice.");
			return result;
		}
		throw new Error("Statuspage notice unavailable.");
	}
}

export function statuspageForRequest(): StatuspageClient {
	return new StatuspageClient(process.env.STATUSPAGE_URL || F5_STATUSPAGE);
}

export function isF5Statuspage(client: StatuspageClient): boolean {
	return client.base === F5_STATUSPAGE;
}

export function findComponents(groups: readonly StatusGroup[], query: string): StatusGroup[] {
	const needle = query.trim().toLowerCase();
	const code = /^(?:[bcd]-)?[a-z]{2,3}\d{1,2}(?=-[a-z]{2,3}$)/.exec(needle)?.[0];
	if (!needle) return [...groups];
	return groups.flatMap(group => {
		if (group.name.toLowerCase().includes(needle)) return [group];
		const members = group.members.filter(
			item =>
				`${item.name} ${item.description}`.toLowerCase().includes(needle) ||
				(code && item.name.toLowerCase().includes(`(${code})`)),
		);
		return members.length ? [{ ...group, members }] : [];
	});
}

export function findNotices(items: readonly StatusNotice[], query: string): StatusNotice[] {
	const needle = query.trim().toLowerCase();
	return items.filter(notice =>
		[notice.name, ...notice.affected, ...notice.updates.map(update => update.body)].some(value =>
			value.toLowerCase().includes(needle),
		),
	);
}
