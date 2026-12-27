import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@f5-sales-demo/pi-tui";
import type { CloudstatusReport } from "../../services/cloudstatus/briefing";
import { type RegionalEdge, regionalEdgeLocation } from "../../services/cloudstatus/regional-edges";
import {
	F5_STATUSPAGE,
	type StatusComponent,
	type StatusGroup,
	type StatusNotice,
	StatuspageClient,
} from "../../services/cloudstatus/statuspage";
import type { UptimeDay, UptimeTimeline, UptimeTimelines } from "../../services/cloudstatus/uptime";
import { safeRecoveryUrl, verifiedWebHyperlink } from "../../tui/hyperlink";
import { theme } from "../theme/theme";
import { RegionalEdgeMapImage, type RegionalEdgeMapStyle, renderRegionalEdgeMap } from "./regional-edge-map";
import { safeToolText } from "./tool-evidence";
import type { TranscriptTooltip } from "./transcript-tooltip";

export interface TranscriptRowDisclosure {
	id: string;
	row: number;
	start: number;
	end: number;
	detailEnd?: number;
	selectionGroup?: string;
	keyboardOnly?: true;
	tooltip?: TranscriptTooltip;
	activate?: () => void;
	open?: boolean;
}

export interface RegionalEdgeSidebar {
	visible(): boolean;
	renderMap(width: number): string[];
	toggle(): void;
	close(): void;
}

const uptimeDateFormat = new Intl.DateTimeFormat("en-GB", {
	timeZone: "UTC",
	day: "numeric",
	month: "short",
	year: "numeric",
});
const placeOrder = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

function utc(value: string): string {
	const at = Date.parse(value);
	return Number.isFinite(at)
		? new Date(at)
				.toISOString()
				.replace(/T/, " ")
				.replace(/\.\d{3}Z$/, " UTC")
		: value;
}

function statusLabel(value: string): string {
	return value.replaceAll("_", " ").replace(/^./, first => first.toUpperCase());
}

export function statusNoticeDocument(notice: StatusNotice): string {
	const literal = (value: string) => safeToolText(value).replace(/[\\`*_{}[\]<>#~|!]/g, "\\$&");
	const heading = notice.kind === "maintenance" ? "Maintenance" : "Incident";
	const status = [heading, statusLabel(notice.status)];
	if (notice.kind === "incident" && notice.impact && notice.impact !== "none")
		status.push(`Impact · ${statusLabel(notice.impact)}`);
	const times = [
		notice.start && `**Starts** ${literal(utc(notice.start))}`,
		notice.end && `**${notice.kind === "maintenance" ? "Ends" : "Resolved"}** ${literal(utc(notice.end))}`,
	].filter(Boolean);
	const updates = notice.updates.flatMap(update => [
		`### ${literal(statusLabel(update.status) || "Update")}`,
		...(update.at ? [literal(utc(update.at))] : []),
		...(update.body ? [literal(update.body)] : []),
		...(update.affected.length ? [`**Affected** ${update.affected.map(literal).join(", ")}`] : []),
	]);
	return [
		`# ${literal(notice.name.replace(/\s+/g, " "))}`,
		literal(status.join(" · ")),
		...(times.length ? [times.join("  \n")] : []),
		...updates,
		...(notice.affected.length
			? ["## Affected components", notice.affected.map(name => `- ${literal(name)}`).join("\n")]
			: []),
	].join("\n\n");
}

export function statusColor(status: string): "success" | "warning" | "error" | "muted" {
	if (status === "operational" || status === "none") return "success";
	if (/major|critical/.test(status)) return "error";
	return status === "unknown" || !status ? "muted" : "warning";
}

export function statusGlyph(status: string): string {
	if (status === "operational" || status === "none") return theme.getSymbolPreset() === "ascii" ? "[+]" : "[✓]";
	if (/major|critical/.test(status)) return theme.status.error;
	if (/maintenance/.test(status)) return theme.status.pending;
	if (status === "unknown" || !status) return "?";
	return theme.status.warning;
}

const descriptiveTerms = new Set([
	"edge",
	"f5",
	"of",
	"point",
	"pop",
	"pops",
	"presence",
	"regional",
	"service",
	"site",
	"the",
]);

function words(value: string): string[] {
	return (
		value
			.normalize("NFKD")
			.replace(/\p{M}/gu, "")
			.toLowerCase()
			.match(/[\p{L}\p{N}]+/gu) ?? []
	);
}

function distinctDescription(component: StatusComponent): string {
	const name = new Set(words(component.name));
	const description = component.description.replace(/^\s*F5 Distributed Cloud\s+/i, "");
	return words(description).some(term => !name.has(term) && !descriptiveTerms.has(term))
		? safeToolText(component.description).replace(/\s+/g, " ").trim()
		: "";
}

function regionalEdgeLabel(edge: RegionalEdge, includeName = true): string {
	return [
		includeName ? edge.name : "",
		edge.region?.replace(/^ves-io-/, ""),
		edge.country?.replace(/^ves-io-/, "").toUpperCase(),
		edge.latitude !== undefined ? `${edge.latitude}, ${edge.longitude}` : "",
		edge.resiliencyZone && `Zone ${edge.resiliencyZone}`,
		edge.state && `Site state ${edge.state}`,
	]
		.filter(Boolean)
		.join(" · ");
}

function link(url: string, label: string): string {
	return safeRecoveryUrl(url) ? verifiedWebHyperlink(url, theme.underline(theme.fg("muted", label))) : "";
}

function noticeTitle(notice: StatusNotice): string {
	const name = safeToolText(notice.name);
	if (notice.kind !== "maintenance") return name;
	return name
		.replace(/^F5 Distributed Cloud:\s+/i, "")
		.replace(
			/^(?:(urgent)\s+|planned\s+)?(?:scheduled\s+)?maintenance notification for\s+(?:F5 Distributed Cloud\s+)?/i,
			(_prefix, urgent) => (urgent ? "Urgent · " : ""),
		)
		.replace(/\s+[—–-]\s+Impact:\s*/i, " · ");
}

function outageDuration(seconds: number): string {
	return seconds < 60 ? "less than a minute" : `${Math.floor(seconds / 60)} min`;
}

export class CloudstatusCardComponent implements Component {
	readonly rowDisclosures: TranscriptRowDisclosure[] = [];
	#expanded: ReadonlySet<string> = new Set();
	readonly #inlineSections = new Set<string>();
	#uptime?: UptimeTimelines;
	#fetching?: AbortController;
	#uptimeError = false;
	readonly #regionalMap: RegionalEdgeMapImage;
	#regionalEdgeSidebar?: RegionalEdgeSidebar;

	constructor(
		readonly id: string,
		public report: CloudstatusReport,
		private readonly refresh: () => void,
		private readonly loadUptime: StatuspageClient["uptime"] = (groups, signal) =>
			new StatuspageClient().uptime(groups, signal),
		private readonly mapStyle: () => RegionalEdgeMapStyle = () => "auto",
		showImages: () => boolean = () => false,
	) {
		this.#regionalMap = new RegionalEdgeMapImage(refresh, showImages);
	}

	setRegionalEdgeSidebar(sidebar: RegionalEdgeSidebar): void {
		this.#regionalEdgeSidebar = sidebar;
	}

	setExpandedRows(expanded: ReadonlySet<string>): void {
		this.#expanded = expanded;
		const briefing = this.report.briefing;
		if (
			!briefing?.source.startsWith(`${F5_STATUSPAGE}/api/v2/`) ||
			["incidents", "maintenance"].includes(this.report.operation) ||
			!briefing.groups.some(group => group.showcase || group.members.some(member => member.showcase)) ||
			!this.#open("services", this.report.operation === "uptime" || briefing.groups.length <= 3) ||
			this.#fetching ||
			this.#uptime ||
			this.#uptimeError
		)
			return;
		const controller = new AbortController();
		this.#fetching = controller;
		void this.loadUptime(briefing.groups, controller.signal)
			.then(
				data => {
					if (!controller.signal.aborted) this.#uptime = data;
				},
				() => {
					if (!controller.signal.aborted) this.#uptimeError = true;
				},
			)
			.finally(() => {
				if (this.#fetching !== controller) return;
				this.#fetching = undefined;
				this.refresh();
			});
	}

	unmount(): void {
		this.#fetching?.abort();
		this.#fetching = undefined;
		this.#regionalMap.dispose();
		this.#regionalEdgeSidebar?.close();
	}

	invalidate(): void {}

	#key(key: string): string {
		return `${this.id}:${key}`;
	}

	#open(key: string, initiallyOpen = false): boolean {
		return this.#expanded.has(this.#key(key)) !== initiallyOpen;
	}

	render(width: number): string[] {
		this.rowDisclosures.length = 0;
		if (width < 1) return [];
		let lines: string[] = [];
		let disclosures = this.rowDisclosures;
		const indent = (depth: number) => " ".repeat(Math.min(depth * 2, Math.max(0, width - 4)));
		const write = (value: string, depth = 0, color?: "muted" | "warning" | "success" | "error") => {
			const pad = indent(depth);
			const clean = safeToolText(value);
			for (const line of wrapTextWithAnsi(clean, Math.max(1, width - pad.length)))
				lines.push(pad + (color ? theme.fg(color, line) : line));
		};
		const writeLink = (url: string, label: string, depth = 0) => {
			const pad = indent(depth);
			const title = truncateToWidth(label, width - pad.length);
			const destination = link(url, title);
			if (destination) lines.push(pad + destination);
		};
		type RowOptions = {
			status?: string;
			muted?: boolean;
			href?: string;
			wrap?: boolean;
			info?: { key: string; text: string };
		};
		const row = (title: string, depth: number, { status = "", muted, href, wrap, info }: RowOptions, marker = "") => {
			const pad = indent(depth);
			const available = width - pad.length;
			const glyph = status ? statusGlyph(status) : "";
			const statusWidth = visibleWidth(glyph);
			const showStatus = statusWidth > 0 && available >= statusWidth + 6;
			const note = status && status !== "operational" && status !== "unknown" ? ` · ${statusLabel(status)}` : "";
			const label = safeToolText(marker + title + note);
			const headingWidth = available - (showStatus ? statusWidth + 2 : 0);
			const showInfo = headingWidth >= 6 ? info : undefined;
			const infoWidth = showInfo ? 4 : 0;
			const continuation = wrap ? Math.min(visibleWidth(marker), Math.max(0, headingWidth - infoWidth - 1)) : 0;
			const [heading = "", ...rest] = wrap
				? wrapTextWithAnsi(label, headingWidth - infoWidth - continuation)
				: [truncateToWidth(label, headingWidth - infoWidth)];
			const headingEnd = pad.length + visibleWidth(heading);
			const gap = showStatus ? " ".repeat(available - visibleWidth(heading) - infoWidth - statusWidth) : "";
			const glyphColor = statusColor(status);
			const outlined = glyph === "[✓]" || glyph === "[+]";
			const badge = showStatus
				? gap +
					(outlined
						? theme.fg("muted", "[") + theme.fg(glyphColor, glyph[1]!) + theme.fg("muted", "]")
						: theme.fg(glyphColor, glyph))
				: "";
			const control = { row: lines.length, start: pad.length, end: headingEnd + infoWidth + visibleWidth(badge) };
			const painted = (href && link(href, heading)) || theme.fg(muted ? "muted" : "text", heading);
			if (showInfo)
				disclosures.push({
					id: this.#key(showInfo.key),
					row: control.row,
					start: headingEnd + 1,
					end: headingEnd + infoWidth,
					tooltip: { above: true, lines: [{ text: showInfo.text }] },
				});
			lines.push(pad + painted + (showInfo ? theme.fg("muted", " (?)") : "") + badge);
			for (const part of rest) lines.push(pad + " ".repeat(continuation) + theme.fg(muted ? "muted" : "text", part));
			return control;
		};
		const fold = (
			key: string,
			title: string,
			depth: number,
			contents: () => void,
			options: RowOptions & { initiallyOpen?: boolean; preview?: () => void; minimumLines?: number } = {},
		) => {
			let body: { lines: string[]; disclosures: TranscriptRowDisclosure[] } | undefined;
			if ((options.minimumLines ?? 0) <= 3) {
				const parent = { lines, disclosures };
				lines = [];
				disclosures = [];
				try {
					contents();
					body = { lines, disclosures };
				} finally {
					({ lines, disclosures } = parent);
				}
			}
			// Opening a child in an inline section must not close that section.
			const inline =
				body &&
				(body.lines.length <= 3 ||
					(this.#inlineSections.has(key) &&
						body.disclosures.some(child => child.open || this.#expanded.has(child.id))));
			if (inline) this.#inlineSections.add(key);
			else this.#inlineSections.delete(key);
			const expandable = !inline;
			const open = !expandable || this.#open(key, options.initiallyOpen);
			const arrow = open ? theme.nav.collapse : theme.nav.expand;
			const marker = expandable ? `${arrow} ` : "";
			const control: TranscriptRowDisclosure = { id: this.#key(key), ...row(title, depth, options, marker) };
			if (expandable) disclosures.push(control);
			options.preview?.();
			if (!open) return true;
			if (body) {
				const offset = lines.length;
				for (const line of body.lines) lines.push(line);
				for (const child of body.disclosures) {
					disclosures.push({
						...child,
						row: child.row + offset,
						detailEnd: child.detailEnd === undefined ? undefined : child.detailEnd + offset,
					});
				}
			} else contents();
			if (expandable) control.detailEnd = lines.length - 1;
			return false;
		};
		const drawUptime = (component: StatusComponent, depth: number) => {
			const timeline = this.#uptime?.[component.id];
			if (!timeline) return;
			const pad = indent(depth);
			const available = width - pad.length;
			if (available < 4) return;
			const window = available >= 90 ? 90 : available >= 60 ? 60 : 30;
			const days = timeline.days.slice(-window);
			const key = `uptime:${component.id}`;
			const group = this.#key(key);
			const isOpen = this.#open(key);
			const selected = isOpen
				? (days.find(day => this.#expanded.has(this.#key(`${key}:${day.date}`))) ?? days.at(-1))
				: undefined;
			const perRow = Math.ceil(days.length / Math.ceil(days.length / available));
			const cellWidth = Math.min(2, Math.floor(available / perRow));
			const chartWidth = perRow * cellWidth;
			for (let offset = 0; offset < days.length; offset += perRow) {
				const band = days.slice(offset, offset + perRow);
				const row = lines.length;
				let bars = "";
				for (const [index, day] of band.entries()) {
					const start = index * cellWidth;
					const end = start + cellWidth;
					const unknown = timeline.startDate && day.date < timeline.startDate;
					const tone = unknown ? "muted" : day.major ? "error" : day.partial ? "warning" : "success";
					const mark = unknown ? "┊" : day.major ? "×" : day.partial ? "▴" : "▮";
					bars += theme.fg(tone, day === selected ? theme.underline(mark) : mark) + " ".repeat(end - start - 1);
					disclosures.push({
						id: this.#key(`${key}:${day.date}`),
						row,
						start: pad.length + start,
						end: pad.length + end,
						selectionGroup: group,
						tooltip: dayTooltip(day, timeline),
					});
				}
				lines.push(pad + bars.trimEnd());
			}
			const percent = timeline.percentages[window];
			const label = percent === undefined ? `${window}-day uptime` : `${percent}% uptime · ${window} days`;
			const left = `${window} days ago`;
			const center = percent === undefined ? "Uptime" : `${percent}% uptime`;
			const right = "Today";
			const room = chartWidth - visibleWidth(left + center + right) - 10;
			const line = "─".repeat(Math.max(0, Math.floor(room / 2)));
			const legend = window !== 30 && room >= 2 ? `${left}  ${line}  ${center}  ${line}  ${right}` : label;
			disclosures.push({ id: group, ...row(legend, depth, { muted: true }), keyboardOnly: true });
		};
		const dayTooltip = (day: UptimeDay, timeline: UptimeTimeline): TranscriptTooltip => {
			const unknown = timeline.startDate && day.date < timeline.startDate;
			const summary = unknown
				? "No data exists for this day."
				: [
						day.major && `Major outage · ${outageDuration(day.major)}`,
						day.partial && `Partial outage · ${outageDuration(day.partial)}`,
					]
						.filter(Boolean)
						.join(" · ") || "No downtime recorded on this day.";
			const lines: TranscriptTooltip["lines"] = [
				{ text: uptimeDateFormat.format(new Date(day.date)), heading: true },
				{ text: summary },
			];
			if (day.events.length) {
				lines.push({ text: "RELATED", tone: "muted", spaceBefore: true });
				for (const event of day.events) {
					const title = safeToolText(event.name);
					const characters = [...title];
					lines.push({
						text: characters.length > 90 ? `${characters.slice(0, 90).join("")}...` : title,
						notice: { id: event.code, title },
					});
				}
			}
			return { style: "uptime-day", lines };
		};
		const drawComponent = (component: StatusComponent, depth: number, title = component.name, muted = false) => {
			const edge = this.report.enrichment?.matched[component.id];
			const description = [distinctDescription(component), edge && regionalEdgeLabel(edge, false)]
				.filter(Boolean)
				.join(" · ");
			row(safeToolText(title), depth, {
				status: component.status,
				muted,
				wrap: depth === 3,
				info: description ? { key: `info:component:${component.id}`, text: description } : undefined,
			});
			drawUptime(component, depth);
		};
		const groupLabel = (name: string, members: readonly StatusComponent[]) => {
			const affected = members.filter(member => member.status !== "operational").length;
			return `${name} · ${affected ? `${affected} of ${members.length} affected` : members.length}`;
		};
		const groupOptions = (group: StatusGroup, f5: boolean): RowOptions => {
			const description = f5 && group.name === "Services" ? "" : distinctDescription(group);
			return {
				status: group.status,
				info: description ? { key: `info:group:${group.id}`, text: description } : undefined,
			};
		};
		const drawNotice = (notice: StatusNotice, depth: number, onlyNotice: boolean, scheduledSection: boolean) => {
			const name = noticeTitle(notice);
			const dates = [notice.start || notice.publishedAt, notice.end]
				.filter(Boolean)
				.map(value => utc(value).replace(/(\d\d:\d\d):00 UTC$/, "$1 UTC"));
			const [start, end] = dates;
			const sameDay = end?.endsWith(" UTC") && start?.endsWith(" UTC") && end.slice(0, 10) === start.slice(0, 10);
			const window =
				start && end ? `${start.replace(/ UTC$/, "")} → ${sameDay ? end.slice(11) : end}` : (start ?? "");
			const observed = Date.parse(this.report.briefing?.observedAt ?? "");
			const inWindow =
				notice.kind === "maintenance" &&
				notice.status === "scheduled" &&
				Date.parse(notice.start) <= observed &&
				Date.parse(notice.end) > observed;
			const status = inWindow ? "In window" : statusLabel(notice.status);
			const affectedCount = new Set(notice.affected).size;
			const meta = [
				scheduledSection && status === "Scheduled" ? "" : status,
				window,
				affectedCount > 0 ? `${affectedCount} affected` : "",
			]
				.filter(Boolean)
				.join(" · ");
			const available = width - indent(depth).length;
			const inlineMeta = !!meta && visibleWidth(`${name} · ${meta}`) + 2 <= available;
			const heading = inlineMeta ? `${name} · ${meta}` : name;
			const preview = () => {
				if (meta && !inlineMeta) write(meta, depth + 1, "muted");
			};
			const known = new Set([
				name.trim().toLowerCase(),
				status.toLowerCase(),
				statusLabel(notice.status).toLowerCase(),
			]);
			const updates = notice.updates.map(update => {
				const key = safeToolText(update.body).replace(/\s+/g, " ").trim().toLowerCase();
				const body = !key || known.has(key) ? "" : update.body;
				known.add(key);
				return { ...update, body };
			});
			const impact =
				/\b(?:minor|major|critical)\b/i.test(notice.impact) && !/\bimpact\s*:/i.test(notice.name)
					? statusLabel(notice.impact)
					: "";
			const shortUpdate = safeToolText(updates[0]?.body ?? "")
				.replace(/\s+/g, " ")
				.trim();
			const inlineUpdate = shortUpdate && visibleWidth(`${heading} · ${shortUpdate}`) <= available;
			const expand = Boolean(
				impact ||
					notice.affected.length ||
					updates.length > 1 ||
					updates.some(update => update.affected.length) ||
					(shortUpdate && !inlineUpdate),
			);
			if (!expand) {
				const line = shortUpdate ? `${heading} · ${shortUpdate}` : heading;
				if (visibleWidth(line) <= available) row(line, depth, { href: notice.link });
				else {
					write(line, depth);
					writeLink(notice.link, "View notice on Statuspage", depth + 1);
				}
				preview();
				return;
			}
			const details = () => {
				if (impact) write(`Impact · ${impact}`, depth + 1);
				const listed = new Set(notice.affected);
				if (listed.size) write(`Affected · ${[...listed].join(", ")}`, depth + 1);
				for (const update of updates) {
					if (updates.length > 1 || (update.at && update.at !== notice.publishedAt))
						write([statusLabel(update.status), utc(update.at)].filter(Boolean).join(" · "), depth + 1, "muted");
					if (update.body) write(update.body, depth + 1);
					const affected = update.affected.filter(value => !listed.has(value));
					if (affected.length) {
						write(`Affected · ${affected.join(", ")}`, depth + 1);
						for (const value of affected) listed.add(value);
					}
				}
				writeLink(notice.link, "View notice on Statuspage", depth + 1);
			};
			if (onlyNotice) {
				write(heading, depth);
				preview();
				details();
			} else
				fold(`notice:${notice.kind}:${notice.id}`, heading, depth, details, {
					preview,
					wrap: true,
					minimumLines: updates.filter(update => update.body.trim()).length,
				});
		};
		const notices = (key: string, label: string, items: StatusNotice[]) => {
			if (!items.length) {
				row(`${label} · None reported`, 0, {});
				return;
			}
			fold(
				key,
				`${label} · ${items.length}`,
				0,
				() => {
					for (const item of items) drawNotice(item, 1, items.length === 1, key === "maintenance");
				},
				{ minimumLines: items.length },
			);
		};

		const { briefing, history, operation, enrichment, enrichmentPending, warnings } = this.report;
		if (briefing) {
			write(`${briefing.page} · ${briefing.status}`, 0, statusColor(briefing.indicator));
			if (!["incidents", "maintenance"].includes(operation) && !briefing.groups.length) {
				row("Service Status · No matching components", 0, {});
			} else if (!["incidents", "maintenance"].includes(operation)) {
				const f5 = briefing.source.startsWith(`${F5_STATUSPAGE}/api/v2/`);
				const services = briefing.groups.filter(group => !group.regional);
				const regions = briefing.groups.filter(group => group.regional);
				const groupCount = services.length + Number(regions.length > 0);
				fold(
					"services",
					`Service Status · ${groupCount} ${groupCount === 1 ? "group" : "groups"}`,
					0,
					() => {
						if (f5) {
							if (this.#fetching) write("Loading uptime…", 1, "muted");
							if (this.#uptimeError) write("Uptime history unavailable", 1, "warning");
						}
						for (const group of services) {
							const closed = fold(
								`group:${group.id}`,
								groupLabel(group.name, group.members),
								1,
								() => {
									for (const member of group.members) drawComponent(member, 2);
								},
								{
									...groupOptions(group, f5),
									minimumLines: group.members.length,
								},
							);
							if (closed) drawUptime(group, 1);
						}
						if (regions.length) {
							const metros = regions.flatMap(region => region.members);
							const sidebar = this.#regionalEdgeSidebar;
							if (sidebar) {
								const open = sidebar.visible();
								const arrow = open ? theme.nav.collapse : theme.nav.expand;
								const control: TranscriptRowDisclosure = {
									id: this.#key("pops"),
									...row(groupLabel("PoPs", metros), 1, {}, `${arrow} `),
									activate: () => sidebar.toggle(),
									open,
								};
								disclosures.push(control);
								if (open) {
									const pad = indent(1);
									for (const line of sidebar.renderMap(width - pad.length)) lines.push(pad + line);
									control.detailEnd = lines.length - 1;
								}
							} else
								fold(
									"pops",
									groupLabel("PoPs", metros),
									1,
									() => {
										if (enrichment) {
											const mapped = metros.flatMap(metro => enrichment.matched[metro.id] ?? []);
											for (const line of renderRegionalEdgeMap(
												mapped,
												width - indent(2).length,
												this.mapStyle(),
												this.#regionalMap,
											))
												lines.push(indent(2) + line);
										}
										for (const region of regions.toSorted((a, b) => placeOrder.compare(a.name, b.name))) {
											row(
												groupLabel(region.name.replace(/\s+PoPs$/i, ""), region.members),
												2,
												groupOptions(region, f5),
											);
											drawUptime(region, 2);
											const locations = region.members.map(component => {
												const { country, state, metro, networkOnly } = regionalEdgeLocation(component.name);
												const site = enrichment?.matched[component.id];
												const order = [country, state, metro, site?.name].filter(Boolean).join(", ");
												return { component, order, title: site ? order : component.name, networkOnly };
											});
											if (enrichment) locations.sort((a, b) => placeOrder.compare(a.order, b.order));
											for (const { component, title, networkOnly } of locations)
												drawComponent(component, 3, title, networkOnly);
										}
									},
									{ minimumLines: regions.length + metros.length },
								);
						}
						if (enrichment?.unmatched.length)
							fold(
								"unmatched",
								`Tenant Regional Edge inventory · ${enrichment.unmatched.length} unmatched`,
								1,
								() => {
									for (const edge of enrichment.unmatched) write(regionalEdgeLabel(edge), 2);
								},
								{ minimumLines: enrichment.unmatched.length },
							);
					},
					{
						initiallyOpen: operation === "uptime" || briefing.groups.length <= 3,
						minimumLines: groupCount,
					},
				);
			}
			if (["briefing", "status", "incidents", "search"].includes(operation))
				notices("incidents", "Current Incidents", briefing.incidents);
			if (["briefing", "status", "maintenance", "search"].includes(operation))
				notices("maintenance", "Scheduled Maintenance", briefing.maintenance);
		}
		if (history) {
			notices("history", "Recent History", history);
			for (const source of this.report.historySources ?? [])
				writeLink(
					source,
					source.includes("maintenances") ? "Public maintenance history" : "Public incident history",
				);
		}
		if (enrichmentPending) write("Reading Regional Edge metadata…", 0, "muted");
		for (const warning of warnings) write(warning, 0, "warning");
		if (this.#regionalEdgeSidebar?.visible() && !disclosures.some(item => item.id === this.#key("pops")))
			this.#regionalEdgeSidebar.close();
		return lines;
	}
}
