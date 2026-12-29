import { apiFields, hasContinuation } from "../tools/xcsh-api-presentation";
import { supportHasErrors } from "./xcsh-support";
import type { SupportAnalysis, SupportEvidence } from "./xcsh-support-analysis";

export interface SupportExpectation {
	resource: string;
	field: string;
	value: string;
	quote: string;
}

type CurrentFact = { field: string; value: string };

export function dnsConfigurationFacts(spec: Record<string, unknown>): CurrentFact[] {
	return [
		{ field: "spec.record_type", value: spec.record_type },
		{ field: "spec.fallback_pool.name", value: apiFields(spec.fallback_pool)?.name },
		{
			field: "spec.response_cache.response_cache_parameters.cache_ttl",
			value: apiFields(apiFields(spec.response_cache)?.response_cache_parameters)?.cache_ttl,
		},
	].flatMap(({ field, value }) =>
		typeof value === "string" || typeof value === "number" ? [{ field, value: String(value) }] : [],
	);
}

const explicitExpectation =
	/^\s*expected\s+[\x60"']?([a-z0-9.-]+)[\x60"']?\s+[\x60"']?(spec\.[a-z0-9_.]+)[\x60"']?\s+(?:to be|=|:)\s+[\x60"']?([a-z0-9_-]+(?:\.[a-z0-9_-]+)*)[\x60"']?[.!]?\s*$/i;

export function reportedSupportExpectation(
	name: string,
	evidence: readonly SupportEvidence[],
): SupportExpectation | null | undefined {
	const settings = new Map<string, SupportExpectation>();
	for (const entry of evidence) {
		if (entry.source !== "case" && entry.source !== "comment") continue;
		for (const line of entry.text.split("\n")) {
			const match = explicitExpectation.exec(line);
			if (match?.[1] !== name) continue;
			const [, resource, field, value] = match;
			settings.set(JSON.stringify([field, value]), { resource, field, value, quote: line.trim() });
		}
	}
	if (settings.size > 1) return null;
	return settings.values().next().value;
}

export function compareSupportConfiguration(
	name: string,
	expectation: SupportExpectation | undefined,
	facts: readonly CurrentFact[],
	evidence: readonly SupportEvidence[],
	configId: string,
): string | undefined {
	if (!expectation || expectation.resource !== name) return;
	const { field, value, quote } = expectation;
	const fieldPhrase = field
		.replace(/^spec\./, "")
		.replace(/[._]/g, " ")
		.toLowerCase();
	const normalizedQuote = quote.toLowerCase().replace(/[._]/g, " ");
	const escapedValue = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const exactValue = new RegExp("(?<![\\w.-])" + escapedValue + "(?=\\.(?:\\s|$)|[^\\w.-]|$)");
	if (
		!normalizedQuote.includes(fieldPhrase) ||
		!exactValue.test(quote) ||
		!(
			/\b(?:expected|target|required|approved|should|must|set|changed|updated|adjusted)\b/i.test(quote) ||
			(/\bto\b/i.test(quote) && /\b(?:switch|raise|increase|reduce|fix)\w*\b/i.test(quote))
		)
	)
		return;
	const source = evidence.find(
		entry =>
			(entry.source === "case" || entry.source === "comment") &&
			entry.text.split("\n").some(line => line.includes(quote)),
	);
	const current = [...new Set(facts.filter(fact => fact.field === field).map(fact => fact.value))];
	if (!source || current.length !== 1) return;
	return (
		(current[0] === value ? "Matches" : "Differs from") +
		" the reported setting for " +
		field +
		": expected " +
		value +
		" [" +
		source.id +
		"], observed " +
		current[0] +
		" [" +
		configId +
		"]."
	);
}

const unhealthySymptom =
	/\b(?:unhealthy|degraded|(?:health[ -]checks?|pools?) (?:is |are |were )?(?:fail(?:ed|ing|ures?)|down)|no healthy (?:pools?|members?))\b/i;
const unrelatedSymptom =
	/\b(?:one|specific|individual) (?:pool|member)\b|\b(?:pool|member) named\b|\b(?:one|specific) (?:answer|record)\b/i;

export function dnsHealthSymptom(evidence: readonly SupportEvidence[], name: string) {
	const reported = evidence.filter(entry => entry.source === "case" || entry.source === "comment");
	const symptom = reported.find(
		entry =>
			unhealthySymptom.test(entry.text) &&
			!unrelatedSymptom.test(entry.text) &&
			/\bdns load[ -]balancer\b/i.test(entry.text) &&
			entry.text.split(/[\s"'\x60/:,;()[\]]+/).some(word => word === name || word === name + "."),
	);
	if (!symptom) return;
	const virtualHosts = [
		...new Set(
			reported.flatMap(entry =>
				Array.from(
					entry.text.matchAll(/^\s*virtual[ -]host\s*:\s*[\x60"']?([a-z0-9][a-z0-9.-]{0,252})[\x60"']?\s*$/gim),
					match => match[1],
				),
			),
		),
	];
	return { ref: symptom.id, virtualHost: virtualHosts[0], ambiguous: virtualHosts.length > 1 };
}

const dnsStatus = new Map([
	["HEALTH_STATUS_UNHEALTHY", "unhealthy"],
	["HEALTH_STATUS_DEGRADED", "degraded"],
	["HEALTH_STATUS_HEALTHY", "healthy"],
	["HEALTH_STATUS_DISABLED", "disabled"],
	["UNHEALTHY", "unhealthy"],
	["DEGRADED", "degraded"],
	["HEALTHY", "healthy"],
	["DISABLED", "disabled"],
]);

export function latestDnsHealth(
	body: unknown,
	name: string,
	virtualHost: string | undefined,
	acceptIdentity: (row: Record<string, unknown>) => boolean,
	now: number,
	reportedAt?: string,
) {
	const envelope = apiFields(body);
	if (
		!envelope ||
		supportHasErrors(envelope) ||
		hasContinuation(envelope) ||
		envelope.partial === true ||
		envelope.has_more === true ||
		!Array.isArray(envelope.items)
	)
		return;
	const matching = envelope.items
		.map(apiFields)
		.filter(row => row?.name === name && (virtualHost === undefined || row.virtual_host === virtualHost));
	const row = matching[0];
	if (!row || matching.length !== 1 || !acceptIdentity(row) || !Array.isArray(row.status)) return;
	const metrics = row.status.map(apiFields);
	if (metrics.some(metric => typeof metric?.timestamp !== "number" || !Number.isFinite(metric.timestamp))) return;
	const latest = metrics.reduce((maximum, metric) => Math.max(maximum, metric!.timestamp as number), 0);
	const time = latest * 1000;
	if (!Number.isFinite(time) || time <= 0 || time > now || (reportedAt && time < Date.parse(reportedAt))) return;
	const values = [...new Set(metrics.filter(metric => metric?.timestamp === latest).map(metric => metric?.value))];
	const state =
		values.length === 1 && typeof values[0] === "string" ? dnsStatus.get(values[0].toUpperCase()) : undefined;
	if (state)
		return {
			state,
			time: new Date(time).toISOString(),
			virtualHost: typeof row.virtual_host === "string" ? row.virtual_host : undefined,
		};
}

export function supportVerificationLines(analysis: SupportAnalysis): string[] {
	if (!analysis.verification) return [];
	const { configuration, recovery } = analysis.verification;
	const issue = analysis.evidence.find(entry => entry.source === "case")?.text.split("\n", 1)[0];
	const audit = analysis.evidence.filter(entry => entry.source === "audit");
	return [
		"",
		"Verification",
		...(issue ? ["Reported issue · " + issue + " [case]"] : []),
		"Configuration · " +
			(configuration?.length
				? configuration.join(" ")
				: "Unverified. The verified configuration could not be compared with an exact reported setting."),
		"Audit history · " +
			(audit.length
				? audit
						.map(
							entry =>
								entry.label +
								" · " +
								(entry.time ?? "event time unavailable") +
								" · " +
								entry.text.split("\n").join(" · ") +
								" [" +
								entry.id +
								"]",
						)
						.join("\n")
				: "Unverified. No retained matching change was available."),
		"Symptom recovery · " +
			(recovery?.length
				? recovery.join(" ")
				: "Unverified. No scoped health observation directly tested the reported symptom."),
	];
}
