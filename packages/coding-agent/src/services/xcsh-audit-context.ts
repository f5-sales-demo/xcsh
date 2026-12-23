/// <reference lib="esnext.temporal" />

import { MIN_AUDIT_WINDOW_MS, wholeUtc } from "./xcsh-audit-window";

const CONTEXT_SENTENCE =
	/^(?:for (?:this|the) (?:exercise|investigation|review), use |the [\w ,-]+ (?:is|are) |use (?:the|these) [\w -]+ (?:by default|as the default) |[a-z][a-z ,-]{0,100} (?:refer to|refers to|ran|was|is) )/i;
const INTERVAL =
	/^([a-z][a-z ,-]{0,100}) (?:refer to|refers to|ran|was|is) (?:on )?((?:\d{4}-\d\d-\d\d)|(?:[A-Za-z]+ \d{1,2}(?:, \d{4})?)) from (\d\d:\d\d(?::\d\d)?) (?:to|through) (\d\d:\d\d(?::\d\d)?) UTC[.]?$/i;
const CALENDAR_DAY =
	/^(?:(monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s+)?(\d{4}-\d\d-\d\d|[a-z]+ \d{1,2}(?:, \d{4})?),?\s+(Toronto|UTC|[a-z_]+(?:\/[a-z0-9_+.-]+)+)(?: (?:local )?time)?$/i;
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const MONTHS = [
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
];

function explicitDay(date: string, context: string, clockYear?: string): string | undefined {
	if (/^\d{4}-\d\d-\d\d$/.test(date)) return date;
	const match = /^([a-z]+) (\d{1,2})(?:, (\d{4}))?$/i.exec(date);
	if (!match) return;
	const [_, month, day, explicitYear] = match;
	const index = MONTHS.indexOf(month!.toLowerCase());
	if (index < 0) return;
	// A named interval without a year needs an explicit date with the same month and day elsewhere.
	const years = new Set(
		[...context.matchAll(new RegExp(`\\b${month} 0?${Number(day)}, (\\d{4})\\b`, "gi"))].map(item => item[1]),
	);
	const year = explicitYear ?? (years.size === 1 ? [...years][0] : years.size === 0 ? clockYear : undefined);
	if (!year) return;
	return `${year}-${String(index + 1).padStart(2, "0")}-${day!.padStart(2, "0")}`;
}

export function declaredAuditCalendarDay(text: string, context: string[]) {
	const date = CALENDAR_DAY.exec(text);
	if (!date) return;
	const [, weekday, localDate, zone] = date;
	const clockYears = new Set(
		context.flatMap(sentence => {
			const match = /\b(\d{4}) at \d\d:\d\d(?::\d\d)? UTC as now\b/i.exec(sentence);
			return match?.[1] ? [match[1]] : [];
		}),
	);
	const isoDate = explicitDay(localDate!, context.join(" "), clockYears.size === 1 ? [...clockYears][0] : undefined);
	if (!isoDate) return;
	try {
		const day = Temporal.PlainDate.from(isoDate);
		if (weekday && WEEKDAYS[day.dayOfWeek - 1] !== weekday.toLowerCase()) return;
		const timeZone = zone!.toLowerCase() === "toronto" ? "America/Toronto" : zone!;
		const toUtc = (date: Temporal.PlainDate) => date.toZonedDateTime(timeZone).toInstant().toString();
		const startTime = toUtc(day);
		const endTime = toUtc(day.add({ days: 1 }));
		if (wholeUtc(startTime) && wholeUtc(endTime) && startTime < endTime) return { startTime, endTime };
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
	}
}

export function declaredAuditWindow(context: string[], label: string) {
	const matches = context.flatMap(sentence => {
		const interval = INTERVAL.exec(sentence);
		if (!interval) return [];
		const labels = interval[1]!
			.toLowerCase()
			.replace(/\band\b/g, ",")
			.split(",")
			.map(item => item.trim().replace(/^the\s+/, ""));
		return labels.includes(label.toLowerCase()) ? [interval] : [];
	});
	if (matches.length !== 1) return;
	const [, , date, from, to] = matches[0]!;
	const day = explicitDay(date!, context.join(" "));
	if (!day) return;
	const toIso = (clock: string) => `${day}T${clock.length === 5 ? `${clock}:00` : clock}Z`;
	const startTime = toIso(from!);
	const endTime = toIso(to!);
	if (!wholeUtc(startTime) || !wholeUtc(endTime) || Date.parse(endTime) - Date.parse(startTime) < MIN_AUDIT_WINDOW_MS)
		return;
	return { startTime, endTime };
}

/** Isolate trailing request clauses after explicit context or audit defaults. */
export function splitAuditContext(question: string, questionClauses = 1) {
	if (/\x60{3}|(?:^|\n)\s*>/.test(question)) return;
	const sentences = question.trim().split(/(?<=[.!?])\s+/);
	if (sentences.length < questionClauses) return;
	const context = sentences.slice(0, -questionClauses);
	if (context.some(sentence => /[;\n]/.test(sentence) || !CONTEXT_SENTENCE.test(sentence))) return;
	return { context, clauses: sentences.slice(-questionClauses) };
}

export function declaredAuditNamespace(context: string[]): string | undefined {
	const namespaces = new Set(
		context.flatMap(sentence => {
			const explicit = /\b([a-z0-9][a-z0-9-]{0,62}) as (?:the )?active namespace[.]?$/i.exec(sentence);
			return explicit?.[1] ? [explicit[1].toLowerCase()] : [];
		}),
	);
	return namespaces.size === 1 ? [...namespaces][0] : undefined;
}

export function defaultAuditWindow(context: string[]) {
	const labels = context.flatMap(sentence => {
		const match =
			/^use (?:the )?([a-z][a-z -]{0,30}?) (?:interval|window) by default for audit (?:queries|lookups|reads)(?: without other bounds)?[.]?$/i.exec(
				sentence,
			);
		return match?.[1] ? [match[1]] : [];
	});
	return labels.length === 1 ? declaredAuditWindow(context, labels[0]!) : undefined;
}
