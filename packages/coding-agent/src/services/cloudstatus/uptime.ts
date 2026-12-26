import { object, text } from "./statuspage";

export interface UptimeDay {
	date: string;
	partial: number;
	major: number;
	events: { name: string; code: string }[];
}

export interface UptimeTimeline {
	days: UptimeDay[];
	startDate?: string;
	percentages: Partial<Record<30 | 60 | 90, number>>;
}

export type UptimeTimelines = Record<string, UptimeTimeline>;
const windows = [
	[30, "thirty"],
	[60, "sixty"],
	[90, "ninety"],
] as const;

function validDate(value: unknown): value is string {
	return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value));
}

function outageSeconds(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(86_400, value) : 0;
}

export function parseUptime(body: unknown, allowedIds: ReadonlySet<string>): UptimeTimelines {
	const data = object(body);
	if (!Array.isArray(data.values) || !data.timelines || Object.keys(object(data.timelines)).length > 120)
		throw new Error("Statuspage returned invalid uptime data.");
	const values = new Map(
		data.values.map(raw => {
			const value = object(raw);
			return [text(value.component), value];
		}),
	);
	return Object.fromEntries(
		Object.entries(object(data.timelines)).flatMap(([id, raw]) => {
			if (!allowedIds.has(id)) return [];
			const timeline = object(raw);
			const component = object(timeline.component);
			if (!Array.isArray(timeline.days) || timeline.days.length !== 90 || component.code !== id) return [];
			const days = timeline.days.flatMap(rawDay => {
				const day = object(rawDay);
				if (!validDate(day.date)) return [];
				const outages = object(day.outages);
				const events: UptimeDay["events"] = Array.isArray(day.related_events)
					? day.related_events.flatMap(rawEvent => {
							const event = object(rawEvent);
							const name = text(event.name);
							const code = text(event.code);
							return name && /^[a-z0-9]{1,40}$/.test(code) ? [{ name, code }] : [];
						})
					: [];
				return [{ date: day.date, partial: outageSeconds(outages.p), major: outageSeconds(outages.m), events }];
			});
			if (
				days.length !== 90 ||
				days.some(
					(day, index) => index > 0 && Date.parse(day.date) - Date.parse(days[index - 1]!.date) !== 86_400_000,
				)
			)
				return [];
			const startDate = component.start_date;
			const percentages = Object.fromEntries(
				windows.flatMap(([days, field]) => {
					const value = values.get(id)?.[field];
					return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
						? [[days, value]]
						: [];
				}),
			);
			return [[id, { days, percentages, ...(validDate(startDate) ? { startDate } : {}) }]];
		}),
	);
}
