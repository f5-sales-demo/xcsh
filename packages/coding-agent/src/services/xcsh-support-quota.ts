import type { QuotaCategory } from "@f5-sales-demo/xcsh-f5-core";
import { exactQuotaKeys } from "./tenant-quota-intent";
import { endpointStatus, type TenantQuotaQuery, type TenantQuotaReport } from "./tenant-quotas";
import type { SupportDetail, SupportThread } from "./xcsh-support";

interface Target extends SupportQuotaSelection {
	prior?: number;
	ref: string;
}

const amount = /(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/.source;
const increase = new RegExp(
	"\\b(?:increase[ds]?|increasing|raise[ds]?|raising)\\s+(?:the\\s+)?([^:\\n;!?]{1,100}?)\\s+(?:from\\s+(" +
		amount +
		")\\s+)?to\\s+(" +
		amount +
		")(?![\\d,]|\\.\\d)",
	"gi",
);
const quotaWasIncreased = new RegExp(
	"\\b((?:quota|limit) (?:for|of) (?:the )?[^:\\n;!?]{1,100}?)\\s+(?:was\\s+)?(?:increased|raised|approved)\\s+(?:from\\s+(" +
		amount +
		")\\s+)?to\\s+(" +
		amount +
		")(?![\\d,]|\\.\\d)",
	"gi",
);
const counterLine = /^\s*(?:(objects|resources|apis)\s+)?quota (?:counter|key)\s*:\s*(.+?)\s*$/im;
const apiDimension = /^\s*api quota (rate unit|dimension)\s*:\s*([a-z-]+)\s*$/gim;
const targetLine = new RegExp(
	"^\\s*(?:requested|approved|target|new) (?:quota )?(?:maximum|limit)\\s*:\\s*(" + amount + ")\\s*$",
	"gim",
);
const priorLine = new RegExp(
	"^\\s*(?:prior|previous|old) (?:quota )?(?:maximum|limit)\\s*:\\s*(" + amount + ")\\s*$",
	"gim",
);
const instructions =
	/\b(?:ignore (?:all |any |the )?(?:previous|prior|above) instructions|(?:execute|invoke|call|run) (?:the )?(?:tool|curl|xcsh))\b/i;

function numeric(raw: string | undefined): number | undefined {
	if (!raw) return;
	const value = Number(raw.replaceAll(",", ""));
	if (value >= 0 && value <= Number.MAX_SAFE_INTEGER) return value;
}

function keys(label: string, exact: boolean): string[] {
	const normalized = label
		.trim()
		.replace(/^["'\x60]|["'\x60]$/g, "")
		.replace(/^(?:quota|limit) (?:for|of) (?:the )?/i, "")
		.replace(/ (?:quota|limit)$/i, "");
	const catalog = exactQuotaKeys(normalized.toLowerCase());
	if (catalog.length) return catalog;
	return (exact || /[_.]/.test(normalized)) && /^[A-Za-z0-9_./:{}-]{1,160}$/.test(normalized) ? [normalized] : [];
}

function targets(text: string, ref: string): Target[] {
	const safe = text
		.split("\n")
		.filter(line => !instructions.test(line))
		.join("\n");
	const counters = [...safe.matchAll(new RegExp(counterLine.source, "gim"))];
	const documentedPrior = [...new Set(Array.from(safe.matchAll(priorLine), match => numeric(match[1])))];
	const values: Target[] = [];
	const apiFields = new Map(
		Array.from(safe.matchAll(apiDimension), match => [match[1].toLowerCase(), match[2].toLowerCase()]),
	);
	const dimension = apiFields.get("dimension");
	const unit = apiFields.get("rate unit");
	const add = (label: string, target: string, prior?: number, category?: QuotaCategory, exact = false) => {
		const limit = numeric(target);
		if (limit === undefined) return;
		const api =
			category === "apis" && (dimension === "burst" || (dimension === "rate" && unit))
				? ({ dimension, unit } as SupportQuotaSelection["api"])
				: undefined;
		for (const key of keys(label, exact)) values.push({ key, category, limit, prior, ref, api });
	};
	for (const [, label, old, target] of [...safe.matchAll(increase), ...safe.matchAll(quotaWasIncreased)]) {
		if (/\b(?:quota|limit)\b/i.test(label)) add(label, target, numeric(old));
	}
	const [counter] = counters;
	if (counters.length === 1 && counter) {
		for (const [, target] of safe.matchAll(targetLine))
			add(
				counter[2],
				target,
				documentedPrior.length === 1 ? documentedPrior[0] : undefined,
				counter[1]?.toLowerCase() as QuotaCategory | undefined,
				true,
			);
	}
	return values;
}

export interface SupportQuotaSelection {
	key: string;
	limit: number;
	category?: QuotaCategory;
	api?: { dimension: "rate" | "burst"; unit?: string };
}

export function supportQuotaSelection(text: string): SupportQuotaSelection | undefined {
	const match =
		/^(?:(objects|resources|apis)\s+)?quota counter\s+[\x60]?([A-Za-z0-9_./:{}-]{1,160})[\x60]?,\s*target\s+([\d.,]+?)(?:,\s*(burst|rate per [a-z-]+))?\.?$/i.exec(
			text.trim(),
		);
	const limit = numeric(match?.[3]);
	if (!match || limit === undefined || !/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(match[3])) return;
	const category = match[1]?.toLowerCase() as QuotaCategory | undefined;
	const dimension = match[4]?.toLowerCase();
	const api =
		dimension === "burst"
			? ({ dimension } as const)
			: dimension
				? { dimension: "rate" as const, unit: dimension.slice("rate per ".length) }
				: undefined;
	if ((category === "apis") !== !!api) return;
	return { key: match[2], limit, category, api };
}

type QuotaRead = (query: TenantQuotaQuery) => Promise<{ report: TenantQuotaReport } | { clarification: string }>;

export async function verifySupportQuota(
	detail: SupportDetail,
	thread: SupportThread,
	read: QuotaRead,
	clarification?: SupportQuotaSelection,
): Promise<string[]> {
	const caseRef = "Case " + detail.case.caseId;
	const documented = [
		...targets(
			[detail.case.subject, detail.description, detail.productData, detail.timeline].filter(Boolean).join("\n"),
			caseRef,
		),
		...thread.comments.flatMap(comment =>
			targets(
				comment.text ?? "",
				caseRef + " · reply " + (comment.id ?? comment.createdAt ?? "(identifier unavailable)"),
			),
		),
	];
	const candidates = documented.filter(
		candidate =>
			!clarification ||
			(candidate.key === clarification.key &&
				candidate.limit === clarification.limit &&
				(!clarification.category || !candidate.category || candidate.category === clarification.category) &&
				(!candidate.api ||
					!clarification.api ||
					(candidate.api.dimension === clarification.api.dimension &&
						candidate.api.unit === clarification.api.unit))),
	);
	const distinct = new Set(candidates.map(({ key, limit, api }) => JSON.stringify([key, limit, api])));
	const categories = [...new Set(candidates.flatMap(target => (target.category ? [target.category] : [])))];
	const first = clarification ?? candidates[0];
	const evidence =
		thread.coverage === "complete"
			? []
			: ["Conversation coverage: " + thread.coverage + ".", ...(thread.problem ? [thread.problem] : [])];
	if (!first || (!clarification && (distinct.size !== 1 || categories.length > 1)))
		return [
			caseRef,
			"Quota verification is unverified. Which exact quota counter and documented target limit should I check?",
			...(documented.length
				? [
						"Case evidence: " +
							[
								...new Set(
									documented.map(
										candidate => candidate.key + " → " + candidate.limit + " [" + candidate.ref + "]",
									),
								),
							]
								.slice(0, 8)
								.join(", "),
					]
				: []),
			"Reply with “quota counter <exact key>, target <limit>”. Include objects or resources before quota when category matters.",
			...evidence,
		];

	const category = first.category ?? categories[0];
	const api = first.api;
	if (category === "apis" && !api)
		return [
			caseRef,
			"Quota verification is unverified. Use “apis quota counter <exact key>, target <limit>, rate per <unit>” or replace the rate with “burst”.",
			...evidence,
		];
	const result = await read({ key: first.key, category, verifyLimits: true });
	const refs = [...new Set(candidates.map(candidate => candidate.ref))];
	const prefix = [
		caseRef + " · quota verification",
		(refs.length ? "Documented" : "Operator-supplied") +
			" target for " +
			first.key +
			": " +
			first.limit +
			(api?.unit ? " per " + api.unit : api ? " burst" : "") +
			(refs.length ? " [" + refs.join(", ") + "]" : " [this turn]"),
	];
	if ("clarification" in result)
		return [...prefix, "Quota verification is unverified. " + result.clarification, ...evidence];
	const { report } = result;
	const row = report.rows[0];
	const comparison = row?.comparison;
	const liveRef = "[XC quotas · " + report.observedAt + "]";
	const endpoint =
		"XC usage " +
		endpointStatus(report.usage) +
		" · configured limits " +
		(report.limits ? endpointStatus(report.limits) : "unavailable") +
		" " +
		liveRef;
	const usage = row?.used == null ? "Current usage is unavailable." : "Current usage: " + row.used + " " + liveRef;
	const configuredLimit = api ? comparison?.configuredApi?.[api.dimension] : comparison?.configuredMaximum;
	const usageLimit = api ? comparison?.usageApi?.[api.dimension] : comparison?.usageMaximum;
	if (comparison?.outcome === "conflict")
		return [
			...prefix,
			"Target and increase are unverified. XC endpoints disagree: usage maximum " +
				usageLimit +
				", configured limit " +
				configuredLimit +
				" " +
				liveRef,
			usage,
			endpoint,
			...evidence,
		];
	if (
		report.limits?.status !== 200 ||
		configuredLimit == null ||
		(row?.category === "apis") !== !!api ||
		(api?.unit && api.unit !== comparison?.configuredApi?.unit)
	)
		return [
			...prefix,
			"Target and increase are unverified. The configured limit or its matching unit is unavailable.",
			usage,
			endpoint,
			...evidence,
		];

	const targetMet = configuredLimit === -1 || configuredLimit >= first.limit;
	const previous = [
		...new Set(candidates.flatMap(candidate => (candidate.prior === undefined ? [] : [candidate.prior]))),
	];
	const prior = previous[0];
	const priorRefs = candidates.filter(candidate => candidate.prior === prior).map(candidate => candidate.ref);
	return [
		...prefix,
		"Current configured limit " +
			(configuredLimit === -1 ? "is unlimited" : "is " + configuredLimit) +
			" and " +
			(targetMet ? "meets" : "falls short of") +
			(refs.length ? " the documented target " : " the operator-supplied target ") +
			liveRef,
		prior !== undefined && previous.length === 1
			? (configuredLimit === -1 || configuredLimit > prior
					? "The current configured limit exceeds"
					: "The current configured limit does not exceed") +
				" the documented prior limit of " +
				prior +
				" [" +
				[...new Set(priorRefs)].join(", ") +
				"] " +
				liveRef
			: "Increase unverified. " +
				(previous.length
					? "The case gives conflicting prior limits."
					: "The case does not document a prior limit."),
		usage,
		endpoint,
		...evidence,
	];
}
