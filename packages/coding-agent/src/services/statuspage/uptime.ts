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

export interface UptimeCalendarMonth {
	start: string;
	percentage?: number;
	days: (UptimeDay & { missing: boolean })[];
}

export interface UptimeCalendar {
	grouped: boolean;
	months: UptimeCalendarMonth[];
}

// Statuspage exposes forty three-month windows in its public calendar.
export const uptimeCalendarPages = 40;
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
				return [
					{
						date: day.date,
						partial: outageSeconds(outages.p),
						major: outageSeconds(outages.m),
						events: parseDayEvents(day.related_events),
					},
				];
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

function parseDayEvents(value: unknown): UptimeDay["events"] {
	return Array.isArray(value)
		? value.flatMap(raw => {
				const event = object(raw);
				const name = text(event.name);
				const code = text(event.code);
				return name && /^[a-z0-9]{1,40}$/.test(code) ? [{ name, code }] : [];
			})
		: [];
}

const monthNames = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];
const invalidCalendar = "Statuspage returned invalid uptime calendar data.";

function calendarDate(value: unknown): string {
	const date = text(value).split("T")[0];
	return validDate(date) && new Date(date).toISOString().slice(0, 10) === date ? date : "";
}

function outageCount(value: unknown): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function parseUptimeCalendar(body: unknown, componentId: string): UptimeCalendar {
	const data = object(body);
	const component = object(data.component);
	if (
		component.id !== componentId ||
		typeof data.is_group !== "boolean" ||
		!Array.isArray(data.months) ||
		data.months.length !== 3
	)
		throw new Error(invalidCalendar);
	const grouped = data.is_group;
	const groupStartDates =
		grouped && Array.isArray(data.group_component_data)
			? data.group_component_data
					.map(object)
					.filter(item => item.is_showcased === true)
					.map(item => calendarDate(item.start_date))
			: [];
	const startDates = groupStartDates.length ? groupStartDates : [calendarDate(component.start_date)];
	const months = data.months.map((raw, index, all): UptimeCalendarMonth => {
		const month = object(raw);
		const year = month.year;
		const number = monthNames.indexOf(text(month.name));
		if (
			typeof year !== "number" ||
			!Number.isInteger(year) ||
			year < 1000 ||
			year > 9999 ||
			number < 0 ||
			!Array.isArray(month.days) ||
			month.days.length > 31
		)
			throw new Error(invalidCalendar);
		const monthStart = new Date(Date.UTC(year, number, 1));
		const start = monthStart.toISOString().slice(0, 10);
		if (index > 0) {
			const previous = object(all[index - 1]);
			const expected = new Date(Date.UTC(Number(previous.year), monthNames.indexOf(text(previous.name)) + 1, 1));
			if (monthStart.getTime() !== expected.getTime()) throw new Error(invalidCalendar);
		}
		// The current window pads the final month with color-only cells for future dates.
		const recordedDays = month.days.slice();
		if (index === all.length - 1) {
			while (recordedDays.length) {
				const trailing = object(recordedDays.at(-1));
				if (typeof trailing.color !== "string" || Object.keys(trailing).length !== 1) break;
				recordedDays.pop();
			}
		}
		const days = recordedDays.map((item: unknown, dayIndex: number) => {
			const day = object(item);
			const date = calendarDate(day.date);
			const expected = start.slice(0, 8) + String(dayIndex + 1).padStart(2, "0");
			if (!date || date !== expected) throw new Error(invalidCalendar);
			const major = grouped ? outageCount(day.mc) : outageSeconds(day.m);
			const partial = grouped ? outageCount(day.pc) : outageSeconds(day.p);
			return {
				date,
				major,
				partial,
				missing: !major && !partial && startDates.every(value => value && date < value),
				events: parseDayEvents(day.events),
			};
		});
		const ratio = month.uptime_percentage;
		const percentage =
			typeof ratio === "number" && Number.isFinite(ratio) && ratio >= 0 && ratio <= 1
				? Math.floor(ratio * 10_000) / 100
				: undefined;
		return { start, days, percentage };
	});
	return { grouped, months };
}
